export type MotionDir = 'opening' | 'closing';

export type DoorRequest = 'open' | 'closed' | 'opening' | 'closing' | 'stopped';

export type GateCommand =
  | { type: 'snap'; state: 'open' | 'closed' }
  | { type: 'ignore'; reason: string }
  | { type: 'pulse'; direction: MotionDir; reverse: boolean; reason: string };

/** Ignore the opposite Target write after reverse so a second START cannot cancel SEA. */
export const ECHO_SUPPRESS_MS = 4000;

/** HomeKit TargetDoorState is 0/1; CurrentDoorState is 0–4. A retap may write either. */
export function doorRequestFromRaw(raw: number): DoorRequest {
  switch (raw) {
    case 0:
      return 'open';
    case 1:
      return 'closed';
    case 2:
      return 'opening';
    case 3:
      return 'closing';
    case 4:
      return 'stopped';
    default:
      return 'open';
  }
}

/**
 * Decide whether a HomeKit Target/Current DoorState write should pulse START.
 * Reverse while opening (OPEN or OPENING retap) must pulse the same START pin as reverse while closing.
 */
export function decideTargetCommand(input: {
  requested: DoorRequest;
  pendingMotion: MotionDir | null;
  currentIsOpening: boolean;
  currentIsClosing: boolean;
  isOpenLimit: boolean;
  isClosedLimit: boolean;
  suppressOpenEcho?: boolean;
  suppressCloseEcho?: boolean;
}): GateCommand {
  const {
    requested,
    pendingMotion,
    currentIsOpening,
    currentIsClosing,
    isOpenLimit,
    isClosedLimit,
    suppressOpenEcho,
    suppressCloseEcho,
  } = input;

  const movingOpen = pendingMotion === 'opening' || currentIsOpening;
  const movingClose = pendingMotion === 'closing' || currentIsClosing;
  const wantsOpen = requested === 'open' || requested === 'opening';
  const wantsClose = requested === 'closed' || requested === 'closing';

  if (requested === 'stopped') {
    return { type: 'ignore', reason: 'stopped-write' };
  }

  // HAP echo after reverse-to-close writes Target OPEN (0) again — and may also write Current.
  // That must not be treated as "open while closing" (which would pulse opening and undo reverse).
  // Do not require pendingMotion === 'closing': Current may still read OPENING when the echo arrives.
  if (suppressOpenEcho && wantsOpen) {
    return { type: 'ignore', reason: 'open-echo-after-reverse-to-close' };
  }

  // Closing reverse pulses opening; a Target CLOSED echo ~3s later was treated as
  // close-while-opening and pulsed START again, which cancelled SEA (16:17:29 then 16:17:32).
  if (suppressCloseEcho && wantsClose) {
    return { type: 'ignore', reason: 'close-echo-after-reverse-to-open' };
  }

  // Reverse while moving beats limit snap (an open-limit glitch must not swallow OPENING reverse).
  if (wantsOpen && movingOpen) {
    return { type: 'pulse', direction: 'closing', reverse: true, reason: 'open-while-opening' };
  }
  if (wantsClose && movingClose) {
    return { type: 'pulse', direction: 'opening', reverse: true, reason: 'close-while-closing' };
  }

  if (wantsOpen) {
    if (isOpenLimit && !movingClose) {
      return { type: 'snap', state: 'open' };
    }
    return {
      type: 'pulse',
      direction: 'opening',
      reverse: movingClose,
      reason: movingClose ? 'open-while-closing' : 'open',
    };
  }

  if (isClosedLimit && !movingOpen) {
    return { type: 'snap', state: 'closed' };
  }
  return {
    type: 'pulse',
    direction: 'closing',
    reverse: movingOpen,
    reason: movingOpen ? 'close-while-opening' : 'close',
  };
}

/**
 * After a reverse pulse, skip the opposite START so a HAP echo cannot cancel it.
 * Never skip the reverse pulse itself (callers pass the reverse direction first).
 */
export function shouldSkipEchoStartPulse(
  direction: MotionDir,
  suppressUndoUntil: number,
  suppressUndoDirection: MotionDir | null,
  now: number,
): boolean {
  return now < suppressUndoUntil && direction === suppressUndoDirection;
}
