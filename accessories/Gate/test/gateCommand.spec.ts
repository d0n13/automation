import assert from 'assert';
import { decideTargetCommand } from '../src/gateCommand';

function pulse(
  requested: 'open' | 'closed',
  pendingMotion: 'opening' | 'closing' | null,
  currentIsOpening = false,
  currentIsClosing = false,
  extras: { isOpenLimit?: boolean; isClosedLimit?: boolean; suppressOpenEcho?: boolean } = {},
) {
  return decideTargetCommand({
    requested,
    pendingMotion,
    currentIsOpening,
    currentIsClosing,
    isOpenLimit: extras.isOpenLimit ?? false,
    isClosedLimit: extras.isClosedLimit ?? false,
    suppressOpenEcho: extras.suppressOpenEcho,
  });
}

assert.deepStrictEqual(
  pulse('open', 'opening', true, false),
  { type: 'pulse', direction: 'closing', reverse: true, reason: 'open-while-opening' },
  'OPEN retap while Opening must pulse START closing',
);

assert.deepStrictEqual(
  pulse('open', 'opening', false, false),
  { type: 'pulse', direction: 'closing', reverse: true, reason: 'open-while-opening' },
  'OPEN retap while pending opening (Current still CLOSED) must pulse START closing',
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
