import {
  AccessoryPlugin,
  CharacteristicGetCallback,
  CharacteristicSetCallback,
  CharacteristicValue,
  HAP,
  Logging,
  Service,
  CharacteristicEventTypes,
} from 'homebridge';

import {GateController} from './gateController';
import { manafacturer, version } from './settings';

/** Poll interval for limit inputs and HomeKit state reconciliation. */
const POLL_INTERVAL_MS = 500;
/**
 * Limits must stay active (active-HIGH on MCP GP0/GP1) continuously for this long
 * before CLOSED/OPEN is reported, so contact bounce and short glitches are ignored.
 */
const LIMIT_STABLE_HOLD_MS = 400;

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
    this.gateService.getCharacteristic(hap.Characteristic.CurrentDoorState)
      .onGet(this.getCurrentGateState.bind(this));

    this.gateService.getCharacteristic(hap.Characteristic.TargetDoorState)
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

  private beginPendingMotion(direction: 'opening' | 'closing'): void {
    this.pendingMotion = direction;
    this.hasReleasedOriginLimit = false;
    this.reversingMotion = false;

    const desiredTarget = direction === 'opening'
      ? this.hap.Characteristic.TargetDoorState.OPEN
      : this.hap.Characteristic.TargetDoorState.CLOSED;

    if (this.targetState !== desiredTarget) {
      this.targetState = desiredTarget;
      this.gateService
        .getCharacteristic(this.hap.Characteristic.TargetDoorState)
        .updateValue(this.targetState);
    }
  }

  private handleGateMovement(direction: 'opening' | 'closing') {
    this.log.debug('Gate movement initiated: ' + direction);
    this.beginPendingMotion(direction);
  }

  private originLimitActive(direction: 'opening' | 'closing'): boolean {
    return direction === 'opening' ? this.gate.isClosed() : this.gate.isOpen();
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
    CurrentDoorState: typeof this.hap.Characteristic.CurrentDoorState,
  ): number {
    const { OPEN, CLOSED, OPENING, CLOSING } = CurrentDoorState;

    // Fully arrived only after debounced limit — never on a raw limit glitch mid-travel.
    if (direction === 'opening' && openLimitStable && !closedLimitStable) {
      return OPEN;
    }
    if (direction === 'closing' && closedLimitStable && !openLimitStable) {
      return CLOSED;
    }

    const originActive = this.originLimitActive(direction);

    if (originActive && (direction === 'opening' ? !isOpen : !isClosed)) {
      if (this.hasReleasedOriginLimit) {
        this.reversingMotion = true;
        if (direction === 'opening') {
          return CLOSED;
        }
        return OPEN;
      }
      return direction === 'opening' ? CLOSED : OPEN;
    }

    if (!isOpen && !isClosed) {
      if (this.reversingMotion) {
        return direction === 'opening' ? CLOSING : OPENING;
      }
      this.hasReleasedOriginLimit = true;
      return direction === 'opening' ? OPENING : CLOSING;
    }

    this.hasReleasedOriginLimit = true;
    return direction === 'opening' ? OPENING : CLOSING;
  }

  private updateLimitHoldTimestamps(isOpenActive: boolean, isClosedActive: boolean, now: number): void {
    this.openLimitActiveSince = isOpenActive ? (this.openLimitActiveSince ?? now) : null;
    this.closedLimitActiveSince = isClosedActive ? (this.closedLimitActiveSince ?? now) : null;
  }

  private isLimitStable(activeSince: number | null, now: number): boolean {
    return activeSince !== null && (now - activeSince) >= LIMIT_STABLE_HOLD_MS;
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
      } else if (closedLimitStable && !openLimitStable) {
        // Hardware auto-close (e.g. drive-through) must win over stale opening motion.
        nextCurrent = CurrentDoorState.CLOSED;
        nextTarget = TargetDoorState.CLOSED;
        this.clearMotionTracking();
      } else if (this.pendingMotion === 'opening') {
        nextTarget = TargetDoorState.OPEN;
        nextCurrent = this.resolvePendingMotionCurrent(
          'opening',
          isOpenSensorActive,
          isClosedSensorActive,
          openLimitStable,
          closedLimitStable,
          CurrentDoorState,
        );
        if (nextCurrent === CurrentDoorState.OPEN) {
          this.clearMotionTracking();
        } else if (nextCurrent === CurrentDoorState.CLOSED) {
          this.clearMotionTracking();
          nextTarget = TargetDoorState.CLOSED;
        } else if (this.reversingMotion && nextCurrent === CurrentDoorState.CLOSING) {
          this.pendingMotion = 'closing';
          this.hasReleasedOriginLimit = false;
          this.reversingMotion = false;
        }
      } else if (this.pendingMotion === 'closing') {
        nextTarget = TargetDoorState.CLOSED;
        nextCurrent = this.resolvePendingMotionCurrent(
          'closing',
          isOpenSensorActive,
          isClosedSensorActive,
          openLimitStable,
          closedLimitStable,
          CurrentDoorState,
        );
        if (nextCurrent === CurrentDoorState.CLOSED) {
          this.clearMotionTracking();
        } else if (this.reversingMotion && nextCurrent === CurrentDoorState.OPENING) {
          this.pendingMotion = 'opening';
          this.hasReleasedOriginLimit = false;
          this.reversingMotion = false;
        } else if (this.reversingMotion && nextCurrent === CurrentDoorState.OPEN) {
          this.clearMotionTracking();
          nextTarget = TargetDoorState.OPEN;
        }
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

  setTargetGateState(value: CharacteristicValue) {
    // value will be hap.Characteristic.TargetDoorState.OPEN (0) or CLOSED (1)
    const target = Number(value);

    this.targetState = target as number;

    if (target === this.hap.Characteristic.TargetDoorState.OPEN) {
      if (this.gate.isOpen()) {
        this.currentState = this.hap.Characteristic.CurrentDoorState.OPEN;
        this.clearMotionTracking();
        this.gateService.getCharacteristic(this.hap.Characteristic.CurrentDoorState).updateValue(this.currentState);
        return;
      }
      // Home retaps the open control while opening; SEA start pulse toggles direction.
      if (
        this.currentState === this.hap.Characteristic.CurrentDoorState.OPENING ||
        this.pendingMotion === 'opening'
      ) {
        this.log.info('Gate reverse requested (open while opening)');
        this.beginPendingMotion('closing');
        this.currentState = this.gate.isOpen()
          ? this.hap.Characteristic.CurrentDoorState.OPEN
          : this.hap.Characteristic.CurrentDoorState.CLOSING;
        this.gate.start('closing');
        this.gateService.getCharacteristic(this.hap.Characteristic.CurrentDoorState).updateValue(this.currentState);
        return;
      }
      if (this.currentState === this.hap.Characteristic.CurrentDoorState.CLOSED ||
          this.currentState === this.hap.Characteristic.CurrentDoorState.CLOSING ||
          this.currentState === this.hap.Characteristic.CurrentDoorState.STOPPED) {
        this.log.info('Gate requested to Open');
        this.beginPendingMotion('opening');
        this.currentState = this.gate.isClosed()
          ? this.hap.Characteristic.CurrentDoorState.CLOSED
          : this.hap.Characteristic.CurrentDoorState.OPENING;
        this.gate.start('opening');
        this.gateService.getCharacteristic(this.hap.Characteristic.CurrentDoorState).updateValue(this.currentState);
      }
    } else if (target === this.hap.Characteristic.TargetDoorState.CLOSED) {
      if (this.gate.isClosed()) {
        this.currentState = this.hap.Characteristic.CurrentDoorState.CLOSED;
        this.clearMotionTracking();
        this.gateService.getCharacteristic(this.hap.Characteristic.CurrentDoorState).updateValue(this.currentState);
        return;
      }
      if (
        this.currentState === this.hap.Characteristic.CurrentDoorState.CLOSING ||
        this.pendingMotion === 'closing'
      ) {
        this.log.info('Gate reverse requested (close while closing)');
        this.beginPendingMotion('opening');
        this.currentState = this.gate.isClosed()
          ? this.hap.Characteristic.CurrentDoorState.CLOSED
          : this.hap.Characteristic.CurrentDoorState.OPENING;
        this.gate.start('opening');
        this.gateService.getCharacteristic(this.hap.Characteristic.CurrentDoorState).updateValue(this.currentState);
        return;
      }
      if (this.currentState === this.hap.Characteristic.CurrentDoorState.OPEN ||
          this.currentState === this.hap.Characteristic.CurrentDoorState.OPENING ||
          this.currentState === this.hap.Characteristic.CurrentDoorState.STOPPED) {
        this.log.info('Gate requested to Close');
        this.beginPendingMotion('closing');
        this.currentState = this.gate.isOpen()
          ? this.hap.Characteristic.CurrentDoorState.OPEN
          : this.hap.Characteristic.CurrentDoorState.CLOSING;
        this.gate.start('closing');
        this.gateService.getCharacteristic(this.hap.Characteristic.CurrentDoorState).updateValue(this.currentState);
      }
    }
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