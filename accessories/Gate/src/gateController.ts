import {Logging} from 'homebridge';
import mcp23009 from 'mcp23009';
import rpio from 'rpio';
import { ECHO_SUPPRESS_MS, MotionDir, shouldSkipEchoStartPulse } from './gateCommand';

const GPIO_GATE_LIGHTS = 13;
const GPIO_AUX_LIGHT = 11;
const MCP23009_ADDR = 0x27;
const IODIR = 0x00;
const IPOL = 0x01;
const START = 7;
const PEDS = 6;
const HOLD = 5;
const OPEN = 0x00;
const CLOSED = 0x01;
const SLEEP_TIME = 500000; // microseconds
const HIGH = 1;
const LOW = 0;

export class GateController {

  private readonly name ='Gate Controller';
  private readonly log: Logging;
  private readonly mcp: mcp23009;
  private gatePostLightsOn = false;
  private movementListener?: (direction: 'opening' | 'closing') => void;
  private holdActive = false;
  /** After a reverse pulse, skip the opposite START so a HAP echo cannot undo it. */
  private suppressUndoUntil = 0;
  private suppressUndoDirection: MotionDir | null = null;

  // Convert library boolean readings into numeric levels for consistent comparisons
  private normalizePinValue(raw: number | boolean): number {
    return typeof raw === 'boolean' ? (raw ? HIGH : LOW) : raw;
  }

  private writeGatePostLights(on: boolean): void {
    rpio.write(GPIO_GATE_LIGHTS, on ? HIGH : LOW);
  }

  setMovementListener(listener: (direction: 'opening' | 'closing') => void): void {
    this.movementListener = listener;
  }

  /**
   * Constructor
   * @param log homekit logging service
   */
  constructor(log: Logging) {
    this.log = log;
    this.mcp = new mcp23009({address: MCP23009_ADDR, device: 1, debug: false});

    // Initialise the gate and external lights (EXT)
    rpio.open(GPIO_GATE_LIGHTS, rpio.OUTPUT, LOW);
    rpio.open(GPIO_AUX_LIGHT, rpio.OUTPUT, LOW);

    this.log.info(this.name + ': Configuring MCP23009 IO directions');
    this.mcp.configRegister(IODIR, 0x1F);     // 0b00011111 - 5 inputs, 3 outputs
    // Non-inverted GPIO; limits read active-HIGH in isLimitActive (PR #3 / Pi wiring).
    this.mcp.configRegister(IPOL, 0x00);

    this.mcp.pinWrite(START, LOW);
    this.mcp.pinWrite(PEDS, LOW);
    this.mcp.pinWrite(HOLD, HIGH);   // Hold is active low

    this.log.info(this.name + ': SEA controller initialised');
  }

  /** Courtesy flash on GPIO 13 (gate post lights). Does not drive SEA START. */
  private flashCourtesyLights(): void {
    const prevState = this.getGatePostLightsState();
    for (let i = 0; i < 5; i++) {
      this.writeGatePostLights(true);
      rpio.msleep(80);
      this.writeGatePostLights(false);
      rpio.msleep(80);
    }
    this.writeGatePostLights(prevState);
    this.gatePostLightsOn = prevState;
  }

  /** 500ms HIGH on MCP GP7 — the SEA START input for both open and close. */
  private pulseStartPin(): void {
    this.mcp.pinWrite(START, HIGH);
    rpio.usleep(SLEEP_TIME);
    this.mcp.pinWrite(START, LOW);
  }

  /**
   * Pulse CN1 STOP (MCP GP5 HOLD, active-low) without setting holdActive,
   * so HomeKit does not snap to STOPPED.
   */
  private pulseHoldStop(): void {
    this.mcp.pinWrite(HOLD, LOW);
    rpio.usleep(SLEEP_TIME);
    this.mcp.pinWrite(HOLD, HIGH);
  }

  /**
   * Pulse the SEA START input (MCP GP7) once per command. Direction never
   * skips the pulse — including closing while already moving.
   * Reverse-to-open: one 500ms GP7 pulse (16:23 closing reverse still moves).
   * Reverse-to-close: START while opening is ignored by SEA (16:24:47 one pulse,
   * gate kept opening). Pulse STOP (GP5) then the same 500ms GP7 START.
   * Arm echo-skip before GPIO so a HAP rewrite cannot fire a second START.
   */
  start(direction: 'opening' | 'closing' = 'opening', opts?: { flash?: boolean; reverse?: boolean }): void {
    const now = Date.now();
    if (shouldSkipEchoStartPulse(direction, this.suppressUndoUntil, this.suppressUndoDirection, now)) {
      this.log.info(
        this.name + ': Start Pulse skipped (HAP echo would undo reverse) GP7 START direction=' + direction,
      );
      return;
    }

    const reverse = !!opts?.reverse;
    const flash = reverse || opts?.flash !== false;
    const holdStop = reverse && direction === 'closing';

    if (reverse) {
      this.suppressUndoUntil = now + ECHO_SUPPRESS_MS;
      this.suppressUndoDirection = direction === 'closing' ? 'opening' : 'closing';
    }

    this.log.info(
      this.name + ': Start Pulse GP7 START direction=' + direction +
        ' reverse=' + reverse + ' flash=' + flash + ' holdStop=' + holdStop,
    );

    if (reverse) {
      if (holdStop) {
        this.pulseHoldStop();
        rpio.usleep(200000);
      }
      this.pulseStartPin();
      if (flash) {
        this.flashCourtesyLights();
      }
    } else {
      if (flash) {
        this.flashCourtesyLights();
      }
      this.pulseStartPin();
    }

    if (direction) {
      this.movementListener?.(direction);
    }
  }

  hold(onoff: boolean): void {

    this.holdActive = onoff;
    // Logic is reversed as STOP state is active LOW - ie: STOP on CN1 is normally tied to ground
    const action = onoff? LOW: HIGH;
    const actionText = onoff? 'Holding': 'Normal';
    this.log.info(this.name + ' ' + actionText);
    this.mcp.pinWrite(HOLD, action);

    // Start the gate when hold is released but only if open
    setTimeout(() => {
      if (onoff === false) {
        if (!this.isClosed()) {
          this.start('closing');
        }
      }
    }, 1000);
  }

  pedestrian(): void {

    this.log.info(this.name + ' Pedertrian');
    this.mcp.pinWrite(PEDS, HIGH);
    rpio.usleep(SLEEP_TIME);
    this.mcp.pinWrite(PEDS, LOW);
  }

  gatePostLights(onoff: boolean): void {

    this.gatePostLightsOn = onoff;
    this.writeGatePostLights(onoff);
    const actionText = onoff ? 'Post Lights ON' : 'Post Lights OFF';
    this.log.info(this.name + ' ' + actionText);
  }

  auxiliaryLights(onoff: boolean): void {

    rpio.write(GPIO_AUX_LIGHT, onoff ? LOW : HIGH);
    const actionText = onoff ? 'Auxilary Lights ON' : 'Auxilary Lights OFF';
    this.log.info(this.name + ' ' + actionText);
  }

  private isLimitActive(pin: number): boolean {
    // Pi @ CLOSED limit (IPOL=0): GP0=0, GP1=1 → active-HIGH on GP1 when closed limit is made.
    const rawValue = this.normalizePinValue(this.mcp.pinRead(pin));
    return rawValue === HIGH;
  }

  isOpen(): boolean {
    return this.isLimitActive(OPEN);
  }

  isClosed(): boolean {
    return this.isLimitActive(CLOSED);
  }

  isHoldActive(): boolean {
    return this.holdActive;
  }

  getGatePostLightsState(): boolean {
    return this.gatePostLightsOn;
  }

  // Expose raw pin reads for debugging (0 or 1)
  getRawOpenPin(): number {
    try {
      return this.normalizePinValue(this.mcp.pinRead(OPEN));
    } catch (error) {
      this.log.error(this.name + ': Failed to read OPEN pin: ' + error);
      return -1;
    }
  }

  getRawClosedPin(): number {
    try {
      return this.normalizePinValue(this.mcp.pinRead(CLOSED));
    } catch (error) {
      this.log.error(this.name + ': Failed to read CLOSED pin: ' + error);
      return -1;
    }
  }
}
