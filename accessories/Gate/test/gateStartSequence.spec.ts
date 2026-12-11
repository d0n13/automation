import assert from 'assert';
import { startActionSequence, type StartAction } from '../src/gateStartSequence';

function indexOf(actions: StartAction[], action: StartAction): number {
  return actions.indexOf(action);
}

function assertFlashBeforeStart(actions: StartAction[], label: string): void {
  const flashAt = indexOf(actions, 'flash');
  const startAt = indexOf(actions, 'startPulse');
  assert.ok(flashAt >= 0, `${label}: flash must run`);
  assert.ok(startAt >= 0, `${label}: startPulse must run`);
  assert.ok(flashAt < startAt, `${label}: GPIO 13 flash must start before GP7 START`);
  assert.strictEqual(actions[0], 'flash', `${label}: first action is flash (visible before motion)`);
}

// Reverse while Opening (close-while-opening / open-while-opening): HOLD then START, after flash.
const reverseToClose = startActionSequence({ direction: 'closing', reverse: true });
assert.deepStrictEqual(
  reverseToClose,
  ['flash', 'holdStop', 'startPulse'],
  'Opening reverse: flash, then HOLD/STOP, then START',
);
assertFlashBeforeStart(reverseToClose, 'Opening reverse (close-while-opening)');
assert.ok(
  indexOf(reverseToClose, 'flash') < indexOf(reverseToClose, 'holdStop'),
  'Opening reverse: flash before HOLD',
);
assert.ok(
  indexOf(reverseToClose, 'holdStop') < indexOf(reverseToClose, 'startPulse'),
  'Opening reverse: HOLD before START (unchanged HOLD+START)',
);

const openWhileOpening = startActionSequence({ direction: 'closing', reverse: true });
assert.deepStrictEqual(
  openWhileOpening,
  ['flash', 'holdStop', 'startPulse'],
  'Open retap while Opening uses the same reverse-to-close sequence',
);
assertFlashBeforeStart(openWhileOpening, 'Opening reverse (open-while-opening)');

// Reverse while Closing (open-while-closing / close-while-closing): START only, after flash.
const reverseToOpen = startActionSequence({ direction: 'opening', reverse: true });
assert.deepStrictEqual(
  reverseToOpen,
  ['flash', 'startPulse'],
  'Closing reverse: flash then START, no HOLD',
);
assertFlashBeforeStart(reverseToOpen, 'Closing reverse (open-while-closing)');
assert.ok(!reverseToOpen.includes('holdStop'), 'Closing reverse must not pulse HOLD');

const closeWhileClosing = startActionSequence({ direction: 'opening', reverse: true });
assert.deepStrictEqual(
  closeWhileClosing,
  ['flash', 'startPulse'],
  'Close retap while Closing uses the same reverse-to-open sequence',
);
assertFlashBeforeStart(closeWhileClosing, 'Closing reverse (close-while-closing)');

// Reverse always flashes for safety even if a caller passes flash: false.
assert.deepStrictEqual(
  startActionSequence({ direction: 'closing', reverse: true, flash: false }),
  ['flash', 'holdStop', 'startPulse'],
  'Opening reverse still flashes when flash:false',
);
assert.deepStrictEqual(
  startActionSequence({ direction: 'opening', reverse: true, flash: false }),
  ['flash', 'startPulse'],
  'Closing reverse still flashes when flash:false',
);

// Idle open/close: flash then START, no HOLD.
assert.deepStrictEqual(
  startActionSequence({ direction: 'opening' }),
  ['flash', 'startPulse'],
);
assert.deepStrictEqual(
  startActionSequence({ direction: 'closing', reverse: false }),
  ['flash', 'startPulse'],
);

// Explicit flash skip is only allowed when not reversing.
assert.deepStrictEqual(
  startActionSequence({ direction: 'opening', flash: false }),
  ['startPulse'],
);
