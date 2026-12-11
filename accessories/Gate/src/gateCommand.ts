export type MotionDir = 'opening' | 'closing';

export type GateCommand =
  | { type: 'snap'; state: 'open' | 'closed' }
  | { type: 'ignore'; reason: string }
  | { type: 'pulse'; direction: MotionDir; reverse: boolean; reason: string };

/**
 * Decide whether a HomeKit TargetDoorState write should pulse START.
 * Reverse while opening (OPEN retap) must pulse the same START pin as reverse while closing.
 */
export function decideTargetCommand(input: {
  requested: 'open' | 'closed';
  pendingMotion: MotionDir | null;
  currentIsOpening: boolean;
  currentIsClosing: boolean;
  isOpenLimit: boolean;
  isClosedLimit: boolean;
  suppressOpenEcho?: boolean;
}): GateCommand {
  const {
    requested,
    pendingMotion,
    currentIsOpening,
    currentIsClosing,
    isOpenLimit,
    isClosedLimit,
    suppressOpenEcho,
  } = input;

  if (requested === 'open') {
    // hap-nodejs writes the SET value (OPEN) back after onSet; iOS may echo OPEN.
    // That echo must not be treated as "open while closing" (which would pulse opening and undo reverse).
    if (suppressOpenEcho && pendingMotion === 'closing') {
      return { type: 'ignore', reason: 'open-echo-after-reverse-to-close' };
    }
    if (isOpenLimit && pendingMotion !== 'closing') {
      return { type: 'snap', state: 'open' };
    }
    if (pendingMotion === 'opening' || currentIsOpening) {
      return { type: 'pulse', direction: 'closing', reverse: true, reason: 'open-while-opening' };
    }
    return {
      type: 'pulse',
      direction: 'opening',
      reverse: pendingMotion === 'closing' || currentIsClosing,
      reason: pendingMotion === 'closing' || currentIsClosing ? 'open-while-closing' : 'open',
    };
  }

  if (isClosedLimit && pendingMotion !== 'opening') {
    return { type: 'snap', state: 'closed' };
  }
  if (pendingMotion === 'closing' || currentIsClosing) {
    return { type: 'pulse', direction: 'opening', reverse: true, reason: 'close-while-closing' };
  }
  return {
    type: 'pulse',
    direction: 'closing',
    reverse: pendingMotion === 'opening' || currentIsOpening,
    reason: pendingMotion === 'opening' || currentIsOpening ? 'close-while-opening' : 'close',
  };
}
