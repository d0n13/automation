export type MotionDir = 'opening' | 'closing';

/** GPIO / MCP actions for one `start()` command, in execution order. */
export type StartAction = 'flash' | 'holdStop' | 'startPulse';

export interface StartSequenceOpts {
  direction?: MotionDir;
  reverse?: boolean;
  flash?: boolean;
}

/**
 * Courtesy lights (GPIO 13) always run before motor START (MCP GP7).
 * Reverse-to-close still HOLD (GP5 STOP) then START, after the flash is visible.
 * Reverse always flashes, even if `flash: false` is passed.
 */
export function startActionSequence(opts: StartSequenceOpts = {}): StartAction[] {
  const direction = opts.direction ?? 'opening';
  const reverse = !!opts.reverse;
  const flash = reverse || opts.flash !== false;
  const holdStop = reverse && direction === 'closing';

  const actions: StartAction[] = [];
  if (flash) {
    actions.push('flash');
  }
  if (holdStop) {
    actions.push('holdStop');
  }
  actions.push('startPulse');
  return actions;
}
