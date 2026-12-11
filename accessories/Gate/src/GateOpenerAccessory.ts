import {
  AccessoryPlugin,
  CharacteristicGetCallback,
  CharacteristicSetCallback,
  CharacteristicValue,
  HAP,
  Logging,
  Perms,
  Service,
  CharacteristicEventTypes,
} from 'homebridge';

import {GateController} from './gateController';
import { decideTargetCommand, doorRequestFromRaw, ECHO_SUPPRESS_MS } from './gateCommand';
import { manafacturer, version } from './settings';

/** Poll interval for limit inputs and HomeKit state reconciliation. */
const POLL_INTERVAL_MS = 500;
/**
 * Limits must stay active (active-HIGH on MCP GP0/GP1) continuously for this long
 * before CLOSED/OPEN is reported, so contact bounce and short glitches are ignored.
 */
const LIMIT_STABLE_HOLD_MS = 400;
/**
 * Origin limit must stay inactive (released) continuously for this long before
 * OPENING/CLOSING is reported. This is observed release, not closed-limit-active.
 */
const LIMIT_RELEASE_HOLD_MS = 400;

export class GateOpenerAccessory implements AccessoryPlugin {

  name: string;

  private readonly log: Logging;
  private readonly hap: HAP;
  private readonly gateService: Service;
  private readonly informationService: Service;
  private readonly gate: GateController;

  private currentState;
  private targetState;
  private obstructionDetected = false;
  private pendingMotion: 'opening' | 'closing' | null = null;
  /** True once the origin limit released after an open command (closed limit when opening). */
  private hasReleasedOriginLimit = false;
  /** Hardware reversed mid-travel (e.g. pedestrian auto-close while opening). */
  private reversingMotion = false;
  private prevClosedLimitActive = false;
  /** Epoch ms when open limit became continuously active; cleared when it releases. */
  private openLimitActiveSince: number | null = null;
  /** Epoch ms when closed limit became continuously active; cleared when it releases. */
  private closedLimitActiveSince: number | null = null;
  /** Epoch ms when open limit became continuously inactive; cleared when it makes. */
  private openLimitInactiveSince: number | null = null;
  /** Epoch ms when closed limit became continuously inactive; cleared when it makes. */
  private closedLimitInactiveSince: number | null = null;
  /**
   * After reverse, ignore the opposite Target write so a second START cannot cancel SEA.
   */
  private suppressOpenEchoUntil = 0;
  private suppressCloseEchoUntil = 0;

  constructor(hap: HAP, log: Logging, name: string, gate: GateController) {

    this.hap = hap;
    this.log = log;
    this.name = name;
    this.gate = gate;
    this.gate.setMovementListener(this.handleGateMovement.bind(this));
    this.gateService = new hap.Service.GarageDoorOpener(name);
    const { CurrentDoorState, TargetDoorState } = hap.Characteristic;
    this.syncStateFromSensors();
    if (this.currentState === undefined) {
      this.currentState = CurrentDoorState.CLOSED;
      this.targetState = TargetDoorState.CLOSED;
    }

    this.monitorValue();

    // create handlers for required characteristics
    // Current is read-only in HAP spec, but a retap while OPENING may write Current (2)
    // instead of Target OPEN (0). Accept that write so it can pulse START.
    this.gateService.getCharacteristic(hap.Characteristic.CurrentDoorState)
      .setProps({
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY, Perms.WRITE_RESPONSE],
      })
      .onGet(this.getCurrentGateState.bind(this))
      .onSet(this.setCurrentGateState.bind(this));

    this.gateService.getCharacteristic(hap.Characteristic.TargetDoorState)
      .setProps({
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY, Perms.WRITE_RESPONSE],
      })
      .onGet(this.getTargetGateState.bind(this))
      .onSet(this.setTargetGateState.bind(this));

    this.gateService.getCharacteristic(hap.Characteristic.ObstructionDetected)
      .onGet(this.handleObstructionDetectedGet.bind(this));

    this.informationService = new hap.Service.AccessoryInformation()
      .setCharacteristic(hap.Characteristic.Manufacturer, manafacturer)
      .setCharacteristic(hap.Characteristic.SerialNumber, '3771fca0-8785-11ec-9a36-771ed0c01cd3')
      .setCharacteristic(hap.Characteristic.FirmwareRevision, version)
      .setCharacteristic(hap.Characteristic.Model, name);
  }

  private clearMotionTracking(): void {
    this.pendingMotion = null;
    this.hasReleasedOriginLimit = false;
    this.reversingMotion = false;
  }

  private beginPendingMotion(direction: 'opening' | 'closing', opts?: { deferTargetPublish?: boolean }): void {
    this.pendingMotion = direction;
    this.hasReleasedOriginLimit = false;
    this.reversingMotion = false;

    const desiredTarget = direction === 'opening'
      ? this.hap.Characteristic.TargetDoorState.OPEN
      : this.hap.Characteristic.TargetDoorState.CLOSED;

    this.targetState = desiredTarget;
    if (opts?.deferTargetPublish) {
      this.publishTargetStateDeferred();
    } else if (
      this.gateService.getCharacteristic(this.hap.Characteristic.TargetDoorState).value !== desiredTarget
    ) {
      this.publishTargetState();
    }
  }

  private publishTargetState(): void {
    this.gateService
      .getCharacteristic(this.hap.Characteristic.TargetDoorState)
      .updateValue(this.targetState);
  }

  /**
   * hap-nodejs handleSetRequest assigns this.value = requested SET value *after* onSet returns.
   * Publish the real Target on the next tick so CLOSED wins over an OPEN retap.
   */
  private publishTargetStateDeferred(): void {
    const target = this.targetState;
    setImmediate(() => {
      if (this.targetState !== target) {
        return;
      }
      this.publishTargetState();
    });
  }

  private handleGateMovement(direction: 'opening' | 'closing') {
    this.log.debug('Gate movement initiated: ' + direction);
    // HomeKit Set is source of truth for commanded pulses; do not reset reverse tracking.
    if (this.pendingMotion !== null) {
      return;
    }
    this.beginPendingMotion(direction);
  }

  private originLimitActive(direction: 'opening' | 'closing'): boolean {
    return direction === 'opening' ? this.gate.isClosed() : this.gate.isOpen();
  }

  private originReleasedStable(direction: 'opening' | 'closing', now: number): boolean {
    return direction === 'opening'
      ? this.isLimitReleased(this.closedLimitInactiveSince, now)
      : this.isLimitReleased(this.openLimitInactiveSince, now);
  }

  /**
   * HomeKit current state for a commanded direction: keep the origin rest label
   * until that origin limit has been released for LIMIT_RELEASE_HOLD_MS.
   */
  private currentStateForCommandedMotion(direction: 'opening' | 'closing'): number {
    const { OPEN, CLOSED, OPENING, CLOSING } = this.hap.Characteristic.CurrentDoorState;
    const now = Date.now();
    const isOpen = this.gate.isOpen();
    const isClosed = this.gate.isClosed();
    this.updateLimitHoldTimestamps(isOpen, isClosed, now);

    if (direction === 'opening') {
      if (isOpen && !isClosed && this.isLimitStable(this.openLimitActiveSince, now)) {
        return OPEN;
      }
      if (isClosed && !isOpen) {
        return CLOSED;
      }
      return this.originReleasedStable('opening', now) ? OPENING : CLOSED;
    }

    if (isClosed && !isOpen && this.isLimitStable(this.closedLimitActiveSince, now)) {
      return CLOSED;
    }
    if (isOpen && !isClosed) {
      return OPEN;
    }
    return this.originReleasedStable('closing', now) ? CLOSING : OPEN;
  }

  private publishCurrentState(): void {
    this.gateService
      .getCharacteristic(this.hap.Characteristic.CurrentDoorState)
      .updateValue(this.currentState);
  }

  /**
   * While pendingMotion is set, derive current state from limits without locking OPENING/CLOSING
   * against hardware auto-reverse (e.g. pedestrian close during open).
   */
  private resolvePendingMotionCurrent(
    direction: 'opening' | 'closing',
    isOpen: boolean,
    isClosed: boolean,
    openLimitStable: boolean,
    closedLimitStable: boolean,
    now: number,
    CurrentDoorState: typeof this.hap.Characteristic.CurrentDoorState,
  ): number {
    const { OPEN, CLOSED, OPENING, CLOSING } = CurrentDoorState;
    const motion = direction === 'opening' ? OPENING : CLOSING;
    const originRest = direction === 'opening' ? CLOSED : OPEN;
    const reverseMotion = direction === 'opening' ? CLOSING : OPENING;

    // Fully arrived only after debounced limit — never on a raw limit glitch mid-travel.
    if (direction === 'opening' && openLimitStable && !closedLimitStable) {
      return OPEN;
    }
    if (direction === 'closing' && closedLimitStable && !openLimitStable) {
      return CLOSED;
    }

    const originActive = this.originLimitActive(direction);
    const originReleased = this.originReleasedStable(direction, now);

    if (originActive && (direction === 'opening' ? !isOpen : !isClosed)) {
      if (this.hasReleasedOriginLimit) {
        this.reversingMotion = true;
        if (direction === 'opening' && closedLimitStable) {
          return CLOSED;
        }
        if (direction === 'closing' && openLimitStable) {
          return OPEN;
        }
        return reverseMotion;
      }
      return originRest;
    }

    if (!isOpen && !isClosed) {
      if (this.reversingMotion) {
        return reverseMotion;
      }
      if (originReleased) {
        this.hasReleasedOriginLimit = true;
        return motion;
      }
      return originRest;
    }

    if (originReleased) {
      this.hasReleasedOriginLimit = true;
      return motion;
    }
    return originRest;
  }

  private updateLimitHoldTimestamps(isOpenActive: boolean, isClosedActive: boolean, now: number): void {
    if (isOpenActive) {
      this.openLimitActiveSince = this.openLimitActiveSince ?? now;
      this.openLimitInactiveSince = null;
    } else {
      this.openLimitActiveSince = null;
      this.openLimitInactiveSince = this.openLimitInactiveSince ?? now;
    }
    if (isClosedActive) {
      this.closedLimitActiveSince = this.closedLimitActiveSince ?? now;
      this.closedLimitInactiveSince = null;
    } else {
      this.closedLimitActiveSince = null;
      this.closedLimitInactiveSince = this.closedLimitInactiveSince ?? now;
    }
  }

  private isLimitStable(activeSince: number | null, now: number): boolean {
    return activeSince !== null && (now - activeSince) >= LIMIT_STABLE_HOLD_MS;
  }

  private isLimitReleased(inactiveSince: number | null, now: number): boolean {
    return inactiveSince !== null && (now - inactiveSince) >= LIMIT_RELEASE_HOLD_MS;
  }

  /** Drive current/target from limit inputs when exactly one limit is active. */
  private syncStateFromSensors(): void {
    const { CurrentDoorState, TargetDoorState } = this.hap.Characteristic;
    const isOpen = this.gate.isOpen();
    const isClosed = this.gate.isClosed();

    if (isClosed && !isOpen) {
      this.currentState = CurrentDoorState.CLOSED;
      this.targetState = TargetDoorState.CLOSED;
      this.clearMotionTracking();
    } else if (isOpen && !isClosed) {
      this.currentState = CurrentDoorState.OPEN;
      this.targetState = TargetDoorState.OPEN;
      this.clearMotionTracking();
    }
  }

  private describeDoorState(state: number): string {
    const { CurrentDoorState } = this.hap.Characteristic;
    switch (state) {
      case CurrentDoorState.OPEN:
        return 'OPEN';
      case CurrentDoorState.CLOSED:
        return 'CLOSED';
      case CurrentDoorState.OPENING:
        return 'OPENING';
      case CurrentDoorState.CLOSING:
        return 'CLOSING';
      case CurrentDoorState.STOPPED:
        return 'STOPPED';
      default:
        return 'UNKNOWN';
    }
  }

  private monitorValue() {

    const currentDoorCharacteristic = this.gateService.getCharacteristic(this.hap.Characteristic.CurrentDoorState);
    const targetDoorCharacteristic = this.gateService.getCharacteristic(this.hap.Characteristic.TargetDoorState);

    setInterval(() => {

      const now = Date.now();
      const isOpenSensorActive = this.gate.isOpen();
      const isClosedSensorActive = this.gate.isClosed();
      this.updateLimitHoldTimestamps(isOpenSensorActive, isClosedSensorActive, now);
      const openLimitStable = this.isLimitStable(this.openLimitActiveSince, now);
      const closedLimitStable = this.isLimitStable(this.closedLimitActiveSince, now);

      const closedLimitRising = isClosedSensorActive && !this.prevClosedLimitActive;
      if (
        this.pendingMotion === 'opening' &&
        this.hasReleasedOriginLimit &&
        closedLimitRising &&
        !isOpenSensorActive
      ) {
        this.reversingMotion = true;
      }
      this.prevClosedLimitActive = isClosedSensorActive;
      const isHoldActive = this.gate.isHoldActive();
      const { CurrentDoorState, TargetDoorState } = this.hap.Characteristic;
      const obstructionCharacteristic = this.gateService.getCharacteristic(this.hap.Characteristic.ObstructionDetected);

      if (this.obstructionDetected) {
        this.obstructionDetected = false;
        obstructionCharacteristic.updateValue(false);
      }

      let nextCurrent = this.currentState;
      let nextTarget = this.targetState;

      if (isHoldActive) {
        nextCurrent = CurrentDoorState.STOPPED;
        if (!closedLimitStable) {
          nextTarget = TargetDoorState.CLOSED;
        }
        this.clearMotionTracking();
      } else if (this.pendingMotion === 'opening') {
        // Still-made closed limit is "just started", not idle CLOSED — do not clear pending.
        nextTarget = TargetDoorState.OPEN;
        nextCurrent = this.resolvePendingMotionCurrent(
          'opening',
          isOpenSensorActive,
          isClosedSensorActive,
          openLimitStable,
          closedLimitStable,
          now,
          CurrentDoorState,
        );
        if (nextCurrent === CurrentDoorState.OPEN) {
          this.clearMotionTracking();
        } else if (this.reversingMotion && nextCurrent === CurrentDoorState.CLOSING) {
          this.pendingMotion = 'closing';
          this.hasReleasedOriginLimit = false;
          this.reversingMotion = false;
          nextTarget = TargetDoorState.CLOSED;
        } else if (this.reversingMotion && nextCurrent === CurrentDoorState.CLOSED) {
          this.clearMotionTracking();
          nextTarget = TargetDoorState.CLOSED;
        }
      } else if (this.pendingMotion === 'closing') {
        nextTarget = TargetDoorState.CLOSED;
        nextCurrent = this.resolvePendingMotionCurrent(
          'closing',
          isOpenSensorActive,
          isClosedSensorActive,
          openLimitStable,
          closedLimitStable,
          now,
          CurrentDoorState,
        );
        if (nextCurrent === CurrentDoorState.CLOSED) {
          this.clearMotionTracking();
        } else if (this.reversingMotion && nextCurrent === CurrentDoorState.OPENING) {
          this.pendingMotion = 'opening';
          this.hasReleasedOriginLimit = false;
          this.reversingMotion = false;
          nextTarget = TargetDoorState.OPEN;
        } else if (this.reversingMotion && nextCurrent === CurrentDoorState.OPEN) {
          this.clearMotionTracking();
          nextTarget = TargetDoorState.OPEN;
        }
      } else if (closedLimitStable && !openLimitStable) {
        nextCurrent = CurrentDoorState.CLOSED;
        nextTarget = TargetDoorState.CLOSED;
        this.clearMotionTracking();
      } else if (openLimitStable && !closedLimitStable) {
        nextCurrent = CurrentDoorState.OPEN;
        nextTarget = TargetDoorState.OPEN;
        this.clearMotionTracking();
      } else if (!isOpenSensorActive && !isClosedSensorActive) {
        nextCurrent = CurrentDoorState.STOPPED;
      } else if (isOpenSensorActive && isClosedSensorActive) {
        nextCurrent = CurrentDoorState.STOPPED;
      }
      // Single limit active but not yet stable: retain current state (debounce).

      if (nextCurrent !== this.currentState) {
        const rawOpen = this.gate.getRawOpenPin();
        const rawClosed = this.gate.getRawClosedPin();
        this.log.info(`Limit inputs raw (GP0=open GP1=closed): open=${rawOpen} closed=${rawClosed}`);
        const from = this.describeDoorState(this.currentState) + ' (' + this.currentState + ')';
        const to = this.describeDoorState(nextCurrent) + ' (' + nextCurrent + ')';
        this.log.debug('Gate state changed: ' + from + ' -> ' + to);
        this.currentState = nextCurrent;
        currentDoorCharacteristic.updateValue(this.currentState);
      }

      if (nextTarget !== this.targetState) {
        this.targetState = nextTarget;
        targetDoorCharacteristic.updateValue(this.targetState);
      }
    }, POLL_INTERVAL_MS);
  }

  getCurrentGateState() {

    switch (this.currentState) {
      case this.hap.Characteristic.CurrentDoorState.OPEN:
        this.log.debug('Current state OPEN');
        break;
      case this.hap.Characteristic.CurrentDoorState.CLOSED:
        this.log.debug('Current state CLOSED');
        break;
      case this.hap.Characteristic.CurrentDoorState.OPENING:
        this.log.debug('Current state OPENING');
        break;
      case this.hap.Characteristic.CurrentDoorState.CLOSING:
        this.log.debug('Current state CLOSING');
        break;
      case this.hap.Characteristic.CurrentDoorState.STOPPED:
        this.log.debug('Current state STOPPED');
        break;
      default:
        break;
    }

    return this.currentState;
  }

  getTargetGateState() {

    return this.targetState ;
  }

  /**
   * HomeKit garage: Current OPENING (2) + Target OPEN (0). A second tap may write
   * Target OPEN again, or Current (OPENING/CLOSING). Both must pulse START GP7.
   * Return the real Target so hap-nodejs WRITE_RESPONSE does not stash OPEN after reverse.
   */
  setTargetGateState(value: CharacteristicValue): CharacteristicValue {
    return this.applyDoorWrite(Number(value), 'Target');
  }

  setCurrentGateState(value: CharacteristicValue): CharacteristicValue {
    return this.applyDoorWrite(Number(value), 'Current');
  }

  private applyDoorWrite(raw: number, source: 'Target' | 'Current'): CharacteristicValue {
    const { CurrentDoorState, TargetDoorState } = this.hap.Characteristic;
    const requested = doorRequestFromRaw(raw);
    const suppressOpenEcho = Date.now() < this.suppressOpenEchoUntil;
    const suppressCloseEcho = Date.now() < this.suppressCloseEchoUntil;

    const command = decideTargetCommand({
      requested,
      pendingMotion: this.pendingMotion,
      currentIsOpening: this.currentState === CurrentDoorState.OPENING,
      currentIsClosing: this.currentState === CurrentDoorState.CLOSING,
      isOpenLimit: this.gate.isOpen(),
      isClosedLimit: this.gate.isClosed(),
      suppressOpenEcho,
      suppressCloseEcho,
    });

    const cmdDetail = command.type === 'pulse'
      ? `pulse ${command.direction} reverse=${command.reverse} reason=${command.reason}`
      : command.type === 'snap'
        ? `snap ${command.state}`
        : `ignore ${command.reason}`;

    this.log.info(
      'Gate SET ' + source + ' raw=' + raw + ' (' + requested + ')' +
        ' current=' + this.describeDoorState(this.currentState) + ' (' + this.currentState + ')' +
        ' target=' + this.targetState +
        ' pending=' + this.pendingMotion +
        ' suppressEcho=' + suppressOpenEcho +
        ' suppressCloseEcho=' + suppressCloseEcho +
        ' cmd=' + cmdDetail,
    );

    if (command.type === 'ignore') {
      if (command.reason === 'open-echo-after-reverse-to-close') {
        this.targetState = TargetDoorState.CLOSED;
        this.publishTargetStateDeferred();
        this.publishCurrentState();
        return source === 'Target' ? TargetDoorState.CLOSED : this.currentState;
      }
      if (command.reason === 'close-echo-after-reverse-to-open') {
        this.targetState = TargetDoorState.OPEN;
        this.publishTargetStateDeferred();
        this.publishCurrentState();
        return source === 'Target' ? TargetDoorState.OPEN : this.currentState;
      }
      this.publishCurrentState();
      return source === 'Target' ? this.targetState : this.currentState;
    }

    if (command.type === 'snap') {
      this.currentState = command.state === 'open' ? CurrentDoorState.OPEN : CurrentDoorState.CLOSED;
      this.targetState = command.state === 'open' ? TargetDoorState.OPEN : TargetDoorState.CLOSED;
      this.clearMotionTracking();
      this.publishCurrentState();
      this.publishTargetState();
      return source === 'Target' ? this.targetState : this.currentState;
    }

    if (command.reverse) {
      this.log.info('Gate reverse requested (' + command.reason + ')');
    } else if (command.direction === 'opening') {
      this.log.info('Gate requested to Open');
    } else {
      this.log.info('Gate requested to Close');
    }

    // Reverse-to-close: STOP then 500ms GP7 (START alone is ignored while opening).
    // Arm echo ignore before start() so a HAP rewrite cannot pulse a second time.
    if (command.reverse) {
      const until = Date.now() + ECHO_SUPPRESS_MS;
      if (command.direction === 'closing') {
        this.suppressOpenEchoUntil = until;
      } else {
        this.suppressCloseEchoUntil = until;
      }
    }
    this.gate.start(command.direction, { reverse: command.reverse });

    // Defer Target publish: hap-nodejs writes the SET value back after onSet unless
    // WRITE_RESPONSE returns CLOSED below.
    this.beginPendingMotion(command.direction, { deferTargetPublish: true });
    this.currentState = this.currentStateForCommandedMotion(command.direction);
    this.publishCurrentState();

    if (command.direction === 'closing') {
      return source === 'Target' ? TargetDoorState.CLOSED : this.currentState;
    }
    return source === 'Target' ? TargetDoorState.OPEN : this.currentState;
  }

  handleObstructionDetectedGet() {

    return this.obstructionDetected;
  }

  getServices(): Service[] {
    return [
      this.informationService,
      this.gateService,
    ];
  }
}

export class GateHoldAccessory implements AccessoryPlugin {

  private readonly log: Logging;
  private holdSwitch = false;
  private name: string;

  private readonly switchService: Service;
  private readonly informationService: Service;
  private readonly gate: GateController;

  constructor(hap: HAP, log: Logging, name: string, gate: GateController) {

    this.log = log;
    this.name = name;
    this.gate = gate;

    this.switchService = new hap.Service.Switch(name);

    this.switchService.getCharacteristic(hap.Characteristic.On)
      .on(CharacteristicEventTypes.GET, (callback: CharacteristicGetCallback) => {
        this.log.debug('Gate hold is ' + (this.holdSwitch ? 'ON' : 'OFF'));
        callback(undefined, this.holdSwitch);
      })
      .on(CharacteristicEventTypes.SET, (value: CharacteristicValue, callback: CharacteristicSetCallback) => {
        try {
          // Use the provided value rather than toggling
          this.holdSwitch = !!value;
          this.log.debug('Setting Gate hold to ' + (this.holdSwitch ? 'ON' : 'OFF'));
          this.gate.hold(this.holdSwitch);
        } catch (error) {
          log.error('rpio failed: ' + error);
        }

        callback();
      });

    this.informationService = new hap.Service.AccessoryInformation()
      .setCharacteristic(hap.Characteristic.Manufacturer, manafacturer)
      .setCharacteristic(hap.Characteristic.SerialNumber, '4f909710-8785-11ec-a437-473ed6a28ef8')
      .setCharacteristic(hap.Characteristic.FirmwareRevision, version)
      .setCharacteristic(hap.Characteristic.Model, name);
  }

  getServices(): Service[] {
    return [
      this.informationService,
      this.switchService,
    ];
  }
}

export class GateLightAccessory implements AccessoryPlugin {

  private readonly log: Logging;
  private switchOn = false;
  name: string;

  private readonly switchService: Service;
  private readonly informationService: Service;
  private readonly gate: GateController;

  constructor(hap: HAP, log: Logging, name: string, gate: GateController) {

    this.log = log;
    this.name = name;
    this.gate = gate;

    this.switchService = new hap.Service.Lightbulb(name);

    // Initialize switchOn from hardware state
    this.switchOn = this.gate.getGatePostLightsState();

    this.switchService.getCharacteristic(hap.Characteristic.On)
      .on(CharacteristicEventTypes.GET, (callback: CharacteristicGetCallback) => {
        // Always return the real hardware state
        callback(undefined, this.gate.getGatePostLightsState());
      })
      .on(CharacteristicEventTypes.SET, (value: CharacteristicValue, callback: CharacteristicSetCallback) => {
        try {
          this.switchOn = !!value;
          this.gate.gatePostLights(this.switchOn);
        } catch (error) {
          log.error('rpio failed: ' + error);
        }
        callback();
      });

    this.informationService = new hap.Service.AccessoryInformation()
      .setCharacteristic(hap.Characteristic.Manufacturer, manafacturer)
      .setCharacteristic(hap.Characteristic.SerialNumber, '3c12f5e2-83c6-11ec-9a02-4b0f2f5da8e6')
      .setCharacteristic(hap.Characteristic.FirmwareRevision, version)
      .setCharacteristic(hap.Characteristic.Model, name);
  }

  getServices(): Service[] {
    return [
      this.informationService,
      this.switchService,
    ];
  }
}