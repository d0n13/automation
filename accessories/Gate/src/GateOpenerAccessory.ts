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
import {
  POLL_INTERVAL_MS,
  beginMotionTracking,
  idleTracking,
  isLimitReleased,
  isLimitStable,
  reconcileGateDoorState,
  updateLimitHoldTimestamps,
  type GateDoorTracking,
  type LimitHoldTimestamps,
} from './gateDoorState';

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
  /** Origin was inactive for at least one poll during this motion (SEA auto-close remake). */
  private hasLeftOrigin = false;
  /** Hardware reversed mid-travel (e.g. pedestrian auto-close while opening). */
  private reversingMotion = false;
  private prevClosedLimitActive = false;
  private limitStamps: LimitHoldTimestamps = {
    openLimitActiveSince: null,
    closedLimitActiveSince: null,
    openLimitInactiveSince: null,
    closedLimitInactiveSince: null,
  };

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

  private readTracking(): GateDoorTracking {
    return {
      pendingMotion: this.pendingMotion,
      hasReleasedOriginLimit: this.hasReleasedOriginLimit,
      hasLeftOrigin: this.hasLeftOrigin,
      reversingMotion: this.reversingMotion,
      currentState: this.currentState,
      targetState: this.targetState,
    };
  }

  private applyTracking(next: GateDoorTracking): void {
    this.pendingMotion = next.pendingMotion;
    this.hasReleasedOriginLimit = next.hasReleasedOriginLimit;
    this.hasLeftOrigin = next.hasLeftOrigin;
    this.reversingMotion = next.reversingMotion;
    this.currentState = next.currentState;
    this.targetState = next.targetState;
  }

  private clearMotionTracking(): void {
    this.applyTracking(idleTracking(this.currentState, this.targetState));
  }

  private beginPendingMotion(direction: 'opening' | 'closing'): void {
    const next = beginMotionTracking(direction, this.currentState);
    this.applyTracking(next);

    if (
      this.gateService.getCharacteristic(this.hap.Characteristic.TargetDoorState).value !== next.targetState
    ) {
      this.gateService
        .getCharacteristic(this.hap.Characteristic.TargetDoorState)
        .updateValue(this.targetState);
    }
  }

  private handleGateMovement(direction: 'opening' | 'closing') {
    this.log.debug('Gate movement initiated: ' + direction);
    // HomeKit Set is source of truth for commanded pulses; do not reset reverse tracking.
    if (this.pendingMotion !== null) {
      return;
    }
    this.beginPendingMotion(direction);
  }

  private originReleasedStable(direction: 'opening' | 'closing', now: number): boolean {
    return direction === 'opening'
      ? isLimitReleased(this.limitStamps.closedLimitInactiveSince, now)
      : isLimitReleased(this.limitStamps.openLimitInactiveSince, now);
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
    this.limitStamps = updateLimitHoldTimestamps(this.limitStamps, isOpen, isClosed, now);

    if (direction === 'opening') {
      if (isOpen && !isClosed && isLimitStable(this.limitStamps.openLimitActiveSince, now)) {
        return OPEN;
      }
      if (isClosed && !isOpen) {
        return CLOSED;
      }
      return this.originReleasedStable('opening', now) ? OPENING : CLOSED;
    }

    if (isClosed && !isOpen && isLimitStable(this.limitStamps.closedLimitActiveSince, now)) {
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
      this.limitStamps = updateLimitHoldTimestamps(
        this.limitStamps,
        isOpenSensorActive,
        isClosedSensorActive,
        now,
      );
      const closedLimitRising = isClosedSensorActive && !this.prevClosedLimitActive;
      this.prevClosedLimitActive = isClosedSensorActive;

      const obstructionCharacteristic = this.gateService.getCharacteristic(this.hap.Characteristic.ObstructionDetected);

      if (this.obstructionDetected) {
        this.obstructionDetected = false;
        obstructionCharacteristic.updateValue(false);
      }

      const prevCurrent = this.currentState;
      const prevTarget = this.targetState;
      const next = reconcileGateDoorState(this.readTracking(), {
        isOpen: isOpenSensorActive,
        isClosed: isClosedSensorActive,
        openLimitStable: isLimitStable(this.limitStamps.openLimitActiveSince, now),
        closedLimitStable: isLimitStable(this.limitStamps.closedLimitActiveSince, now),
        openLimitReleased: isLimitReleased(this.limitStamps.openLimitInactiveSince, now),
        closedLimitReleased: isLimitReleased(this.limitStamps.closedLimitInactiveSince, now),
        closedLimitRising,
        isHoldActive: this.gate.isHoldActive(),
      });
      this.applyTracking(next);

      if (next.currentState !== prevCurrent) {
        const rawOpen = this.gate.getRawOpenPin();
        const rawClosed = this.gate.getRawClosedPin();
        this.log.info(`Limit inputs raw (GP0=open GP1=closed): open=${rawOpen} closed=${rawClosed}`);
        const from = this.describeDoorState(prevCurrent) + ' (' + prevCurrent + ')';
        const to = this.describeDoorState(next.currentState) + ' (' + next.currentState + ')';
        this.log.debug('Gate state changed: ' + from + ' -> ' + to);
        currentDoorCharacteristic.updateValue(this.currentState);
      }

      if (next.targetState !== prevTarget) {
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
    const { CurrentDoorState, TargetDoorState } = this.hap.Characteristic;

    this.targetState = target as number;

    if (target === TargetDoorState.OPEN) {
      // Idle at open limit: no pulse. Do not snap if a close is already in progress.
      if (this.gate.isOpen() && this.pendingMotion !== 'closing') {
        this.currentState = CurrentDoorState.OPEN;
        this.clearMotionTracking();
        this.publishCurrentState();
        return;
      }
      // Open retap while opening; SEA start pulse toggles direction.
      // Current may still be CLOSED until the closed limit has been released for LIMIT_RELEASE_HOLD_MS.
      if (
        this.pendingMotion === 'opening' ||
        this.currentState === CurrentDoorState.OPENING
      ) {
        this.log.info('Gate reverse requested (open while opening)');
        this.beginPendingMotion('closing');
        this.currentState = this.currentStateForCommandedMotion('closing');
        this.gate.start('closing');
        this.publishCurrentState();
        return;
      }
      this.log.info('Gate requested to Open');
      this.beginPendingMotion('opening');
      this.currentState = this.currentStateForCommandedMotion('opening');
      this.gate.start('opening');
      this.publishCurrentState();
      return;
    }

    if (target === TargetDoorState.CLOSED) {
      // Idle at closed limit: no pulse. Do not snap if an open is already in progress
      // (closed limit may still be made for a few hundred ms after the start pulse).
      if (this.gate.isClosed() && this.pendingMotion !== 'opening') {
        this.currentState = CurrentDoorState.CLOSED;
        this.clearMotionTracking();
        this.publishCurrentState();
        return;
      }
      if (
        this.pendingMotion === 'closing' ||
        this.currentState === CurrentDoorState.CLOSING
      ) {
        this.log.info('Gate reverse requested (close while closing)');
        this.beginPendingMotion('opening');
        this.currentState = this.currentStateForCommandedMotion('opening');
        this.gate.start('opening');
        this.publishCurrentState();
        return;
      }
      this.log.info('Gate requested to Close');
      this.beginPendingMotion('closing');
      this.currentState = this.currentStateForCommandedMotion('closing');
      this.gate.start('closing');
      this.publishCurrentState();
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