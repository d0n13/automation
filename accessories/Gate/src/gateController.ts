import {Logging} from 'homebridge';
import mcp23009 from 'mcp23009';
import rpio from 'rpio';
import { runInThisContext } from 'vm';

const GPIO_GATE_LIGHTS = 13;
const GPIO_AUX_LIGHT = 11;
const MCP23009_ADDR = 0x27;
const IODIR = 0x00;
const IPOL = 0x01;
/** GP0/GP1 limit inputs: pull-ups, active when switched to ground — invert for active-high reads */
const LIMIT_INPUT_POLARITY = 0x03;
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
    this.mcp.configRegister(IPOL, LIMIT_INPUT_POLARITY);

    this.mcp.pinWrite(START, LOW);
    this.mcp.pinWrite(PEDS, LOW);
    this.mcp.pinWrite(HOLD, HIGH);   // Hold is active low

    this.log.info(this.name + ': SEA controller initialised');
  }

  start(direction: 'opening' | 'closing' = 'opening'): void {
    // Preserve the user-selected light state before flashing
    const prevState = this.getGatePostLightsState();

    // Flash the gate lights quickly 5 times
    for (let i = 0; i < 5; i++) {
      this.writeGatePostLights(true);
      rpio.msleep(80);
      this.writeGatePostLights(false);
      rpio.msleep(80);
    }

    // Restore the light state exactly as it was
    this.writeGatePostLights(prevState);
    this.gatePostLightsOn = prevState;

    this.log.info(this.name + ': Start Pulse');
    this.mcp.pinWrite(START, HIGH);
    rpio.usleep(SLEEP_TIME);
    this.mcp.pinWrite(START, LOW);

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

  isOpen(): boolean {
    // The SEA controller input is considered active when HIGH.
    // Return true when the 'OPEN' input is active.
    const rawValue = this.normalizePinValue(this.mcp.pinRead(OPEN));
    return rawValue === HIGH;
  }

  isClosed(): boolean {
    // The SEA controller input is considered active when HIGH.
    // Return true when the 'CLOSED' input is active.
    const rawValue = this.normalizePinValue(this.mcp.pinRead(CLOSED));
    return rawValue === HIGH;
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
