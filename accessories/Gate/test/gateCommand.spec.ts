import assert from 'assert';
import {
  decideTargetCommand,
  doorRequestFromRaw,
  shouldSkipEchoStartPulse,
} from '../src/gateCommand';

function pulse(
  requested: 'open' | 'closed' | 'opening' | 'closing' | 'stopped',
  pendingMotion: 'opening' | 'closing' | null,
  currentIsOpening = false,
  currentIsClosing = false,
  extras: {
    isOpenLimit?: boolean;
    isClosedLimit?: boolean;
    suppressOpenEcho?: boolean;
    suppressCloseEcho?: boolean;
  } = {},
) {
  return decideTargetCommand({
    requested,
    pendingMotion,
    currentIsOpening,
    currentIsClosing,
    isOpenLimit: extras.isOpenLimit ?? false,
    isClosedLimit: extras.isClosedLimit ?? false,
    suppressOpenEcho: extras.suppressOpenEcho,
    suppressCloseEcho: extras.suppressCloseEcho,
  });
}

assert.strictEqual(doorRequestFromRaw(0), 'open');
assert.strictEqual(doorRequestFromRaw(1), 'closed');
assert.strictEqual(doorRequestFromRaw(2), 'opening');
assert.strictEqual(doorRequestFromRaw(3), 'closing');
assert.strictEqual(doorRequestFromRaw(4), 'stopped');

assert.deepStrictEqual(
  pulse('open', 'opening', true, false),
  { type: 'pulse', direction: 'closing', reverse: true, reason: 'open-while-opening' },
  'OPEN retap while Opening must pulse START closing',
);

assert.deepStrictEqual(
  pulse('opening', 'opening', true, false),
  { type: 'pulse', direction: 'closing', reverse: true, reason: 'open-while-opening' },
  'Current OPENING (2) retap while Opening must pulse START closing',
);

assert.deepStrictEqual(
  pulse('open', 'opening', false, false),
  { type: 'pulse', direction: 'closing', reverse: true, reason: 'open-while-opening' },
  'OPEN retap while pending opening (Current still CLOSED) must pulse START closing',
);

assert.deepStrictEqual(
  pulse('open', null, true, false),
  { type: 'pulse', direction: 'closing', reverse: true, reason: 'open-while-opening' },
  'OPEN while Current OPENING even if pendingMotion cleared must pulse START closing',
);

assert.deepStrictEqual(
  pulse('open', 'opening', true, false, { isOpenLimit: true }),
  { type: 'pulse', direction: 'closing', reverse: true, reason: 'open-while-opening' },
  'OPEN retap while Opening must reverse even if open limit glitches',
);

assert.deepStrictEqual(
  pulse('open', 'closing', false, true),
  { type: 'pulse', direction: 'opening', reverse: true, reason: 'open-while-closing' },
  'Open while Closing must pulse START opening',
);

assert.deepStrictEqual(
  pulse('closed', 'closing', false, true),
  { type: 'pulse', direction: 'opening', reverse: true, reason: 'close-while-closing' },
  'Close retap while Closing must pulse START opening',
);

assert.deepStrictEqual(
  pulse('closing', 'closing', false, true),
  { type: 'pulse', direction: 'opening', reverse: true, reason: 'close-while-closing' },
  'Current CLOSING retap while Closing must pulse START opening',
);

assert.deepStrictEqual(
  pulse('closed', 'opening', true, false),
  { type: 'pulse', direction: 'closing', reverse: true, reason: 'close-while-opening' },
  'Close while Opening must pulse START closing',
);

assert.deepStrictEqual(
  pulse('open', 'closing', false, true, { suppressOpenEcho: true }),
  { type: 'ignore', reason: 'open-echo-after-reverse-to-close' },
  'HAP/iOS OPEN echo after reverse-to-close must not pulse opening',
);

assert.deepStrictEqual(
  pulse('open', 'closing', true, false, { suppressOpenEcho: true }),
  { type: 'ignore', reason: 'open-echo-after-reverse-to-close' },
  'OPEN echo must not pulse even if Current still OPENING',
);

assert.deepStrictEqual(
  pulse('opening', null, true, false, { suppressOpenEcho: true }),
  { type: 'ignore', reason: 'open-echo-after-reverse-to-close' },
  'Current OPENING echo after reverse-to-close must not pulse opening',
);

assert.deepStrictEqual(
  pulse('closed', 'opening', true, false, { suppressCloseEcho: true }),
  { type: 'ignore', reason: 'close-echo-after-reverse-to-open' },
  'HAP CLOSED echo after reverse-to-open must not pulse closing',
);

assert.deepStrictEqual(
  pulse('closing', 'opening', true, false, { suppressCloseEcho: true }),
  { type: 'ignore', reason: 'close-echo-after-reverse-to-open' },
  'Current CLOSING echo after reverse-to-open must not pulse closing',
);

assert.deepStrictEqual(
  pulse('closed', 'opening', true, false, { suppressCloseEcho: false }),
  { type: 'pulse', direction: 'closing', reverse: true, reason: 'close-while-opening' },
  'Close while Opening after echo window must still pulse',
);

assert.deepStrictEqual(
  pulse('open', null, false, false, { isOpenLimit: true }),
  { type: 'snap', state: 'open' },
);

assert.deepStrictEqual(
  pulse('closed', null, false, false, { isClosedLimit: true }),
  { type: 'snap', state: 'closed' },
);

assert.deepStrictEqual(
  pulse('open', null, false, false, { isClosedLimit: true }),
  { type: 'pulse', direction: 'opening', reverse: false, reason: 'open' },
);

assert.deepStrictEqual(
  pulse('closed', null, false, false, { isOpenLimit: true }),
  { type: 'pulse', direction: 'closing', reverse: false, reason: 'close' },
);

assert.deepStrictEqual(
  pulse('stopped', 'opening', true, false),
  { type: 'ignore', reason: 'stopped-write' },
);

assert.strictEqual(
  shouldSkipEchoStartPulse('opening', Date.now() + 1500, 'opening', Date.now()),
  true,
  'echo opening pulse after reverse-to-close must be skipped',
);

assert.strictEqual(
  shouldSkipEchoStartPulse('closing', Date.now() + 1500, 'opening', Date.now()),
  false,
  'reverse-to-close START must never be skipped as an echo',
);

assert.strictEqual(
  shouldSkipEchoStartPulse('opening', 0, 'opening', Date.now()),
  false,
  'open-while-closing after echo window must still pulse',
);
