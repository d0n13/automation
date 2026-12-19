import { startActionSequence, type StartAction } from './gateStartSequence';

/**
 * Software workaround for the hardware START pull-up (MCP23009 GP7 / R5 10k to 3.3V)
 * that holds START during Linux boot until 3.3V/MCP init. SEA treats that as a held
 * START and may leave the gate open. This is not a substitute for moving R5/R6 to GND.
 *
 * One-shot only: after plugin/accessory start, wait this delay, then check limits once.
 * Do not loop.
 */
export const BOOT_CLOSE_DELAY_MS = 90_000;

export type MotionDir = 'opening' | 'closing';

export type BootCloseDecision =
  | { type: 'close'; direction: 'closing'; reverse: false; reason: 'boot-open-limit' }
  | { type: 'noop'; reason: 'already-closed' | 'not-fully-open' | 'already-closing' };

export interface BootCloseSensors {
  isOpenLimit: boolean;
  isClosedLimit: boolean;
  pendingMotion: MotionDir | null;
}

/**
 * After the 90s delay: close only if the open limit is held (fully open).
 * Already closed → no START. Mid-travel opening/closing → no START unless fully open.
 * If already closing at the open limit, skip so a second Close cannot reverse to open.
 */
export function decideBootClose(input: BootCloseSensors): BootCloseDecision {
  const { isOpenLimit, isClosedLimit, pendingMotion } = input;

  if (isClosedLimit && !isOpenLimit) {
    return { type: 'noop', reason: 'already-closed' };
  }

  if (!(isOpenLimit && !isClosedLimit)) {
    return { type: 'noop', reason: 'not-fully-open' };
  }

  if (pendingMotion === 'closing') {
    return { type: 'noop', reason: 'already-closing' };
  }

  return {
    type: 'close',
    direction: 'closing',
    reverse: false,
    reason: 'boot-open-limit',
  };
}

/** Same GPIO sequence as a normal Close from rest: flash then START (HOLD only if reverse). */
export function bootCloseStartActions(decision: BootCloseDecision): StartAction[] {
  if (decision.type !== 'close') {
    return [];
  }
  return startActionSequence({ direction: decision.direction, reverse: decision.reverse });
}

export function runBootCloseCheck(
  sensors: BootCloseSensors,
  close: () => void,
): BootCloseDecision {
  const decision = decideBootClose(sensors);
  if (decision.type === 'close') {
    close();
  }
  return decision;
}

export type ScheduleTimeout = (callback: () => void, delayMs: number) => unknown;

/**
 * Spawn a one-shot timer (not an interval). The callback is not rescheduled.
 */
export function scheduleBootCloseCheck(
  onDue: () => void,
  opts?: { delayMs?: number; setTimeoutFn?: ScheduleTimeout },
): unknown {
  const delayMs = opts?.delayMs ?? BOOT_CLOSE_DELAY_MS;
  const setTimeoutFn = opts?.setTimeoutFn ?? setTimeout;
  return setTimeoutFn(() => {
    onDue();
  }, delayMs);
}
