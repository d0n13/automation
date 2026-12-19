import assert from 'assert';
import {
  BOOT_CLOSE_DELAY_MS,
  bootCloseStartActions,
  decideBootClose,
  runBootCloseCheck,
  scheduleBootCloseCheck,
  type BootCloseSensors,
} from '../src/gateBootClose';

function sensors(partial: Partial<BootCloseSensors> = {}): BootCloseSensors {
  return {
    isOpenLimit: false,
    isClosedLimit: false,
    pendingMotion: null,
    ...partial,
  };
}

// --- After 90s, open limit held → close the same way as a normal Close ---

const openRest = decideBootClose(sensors({ isOpenLimit: true }));
assert.deepStrictEqual(
  openRest,
  { type: 'close', direction: 'closing', reverse: false, reason: 'boot-open-limit' },
  'after 90s, open limit held → command Close',
);
assert.deepStrictEqual(
  bootCloseStartActions(openRest),
  ['flash', 'startPulse'],
  'boot close uses the normal Close sequence: flash-before-START, no HOLD',
);

const openWhileStillPendingOpen = decideBootClose(
  sensors({ isOpenLimit: true, pendingMotion: 'opening' }),
);
assert.deepStrictEqual(
  openWhileStillPendingOpen,
  { type: 'close', direction: 'closing', reverse: false, reason: 'boot-open-limit' },
  'fully open (open limit held) still closes even if pendingMotion is opening',
);

let closeCalls = 0;
const openRun = runBootCloseCheck(sensors({ isOpenLimit: true }), () => {
  closeCalls += 1;
});
assert.strictEqual(openRun.type, 'close');
assert.strictEqual(closeCalls, 1, 'after 90s open → close() once');

// --- Already closed → no START ---

assert.deepStrictEqual(
  decideBootClose(sensors({ isClosedLimit: true })),
  { type: 'noop', reason: 'already-closed' },
  'already closed → no start',
);
assert.deepStrictEqual(
  bootCloseStartActions(decideBootClose(sensors({ isClosedLimit: true }))),
  [],
  'already closed produces no GPIO sequence',
);

closeCalls = 0;
const closedRun = runBootCloseCheck(sensors({ isClosedLimit: true }), () => {
  closeCalls += 1;
});
assert.strictEqual(closedRun.type, 'noop');
assert.strictEqual(closedRun.reason, 'already-closed');
assert.strictEqual(closeCalls, 0, 'already closed → close() not called');

// --- Mid-travel: do not close unless the open limit is held ---

assert.deepStrictEqual(
  decideBootClose(sensors({ pendingMotion: 'opening' })),
  { type: 'noop', reason: 'not-fully-open' },
  'opening mid-travel (no rest limit) → no start',
);
assert.deepStrictEqual(
  decideBootClose(sensors({ pendingMotion: 'closing' })),
  { type: 'noop', reason: 'not-fully-open' },
  'closing mid-travel (no rest limit) → no start',
);
assert.deepStrictEqual(
  decideBootClose(sensors({ isOpenLimit: true, pendingMotion: 'closing' })),
  { type: 'noop', reason: 'already-closing' },
  'already closing at the open limit → no second Close (would reverse)',
);

closeCalls = 0;
runBootCloseCheck(sensors({ pendingMotion: 'opening' }), () => {
  closeCalls += 1;
});
assert.strictEqual(closeCalls, 0, 'mid-travel opening → no close');

// --- Timer is once: one setTimeout at 90s, callback does not reschedule ---

assert.strictEqual(BOOT_CLOSE_DELAY_MS, 90_000, 'boot close delay is 90 seconds');

const timeoutCalls: Array<{ delayMs: number }> = [];
let dueFn: (() => void) | undefined;
const fakeSetTimeout = (callback: () => void, delayMs: number) => {
  timeoutCalls.push({ delayMs });
  dueFn = callback;
  return 1;
};

let checkRuns = 0;
scheduleBootCloseCheck(() => {
  checkRuns += 1;
}, { setTimeoutFn: fakeSetTimeout });

assert.strictEqual(timeoutCalls.length, 1, 'scheduleBootCloseCheck uses one timer');
assert.strictEqual(timeoutCalls[0].delayMs, 90_000, 'timer waits 90 seconds');
assert.ok(dueFn, 'one-shot callback was registered');

dueFn();
assert.strictEqual(checkRuns, 1, 'timer callback runs the check once');
assert.strictEqual(timeoutCalls.length, 1, 'firing the timer does not schedule another');

dueFn();
assert.strictEqual(checkRuns, 2, 'manual re-invoke still does not spawn a new timer');
assert.strictEqual(timeoutCalls.length, 1, 'timer remains one-shot even if check is re-run');

closeCalls = 0;
scheduleBootCloseCheck(() => {
  runBootCloseCheck(sensors({ isOpenLimit: true }), () => {
    closeCalls += 1;
  });
}, { delayMs: BOOT_CLOSE_DELAY_MS, setTimeoutFn: fakeSetTimeout });

assert.strictEqual(timeoutCalls.length, 2, 'a second schedule is a separate one-shot, not a loop');
assert.strictEqual(timeoutCalls[1].delayMs, 90_000);
dueFn();
assert.strictEqual(closeCalls, 1, 'scheduled open check closes once after 90s');
assert.strictEqual(timeoutCalls.length, 2, 'open→close path does not loop the timer');
