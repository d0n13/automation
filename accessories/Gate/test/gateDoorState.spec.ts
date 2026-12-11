import assert from 'assert';
import {
  CurrentDoor,
  TargetDoor,
  beginMotionTracking,
  idleTracking,
  isLimitReleased,
  isLimitStable,
  reconcileGateDoorState,
  updateLimitHoldTimestamps,
  type GateDoorSensors,
  type GateDoorTracking,
} from '../src/gateDoorState';

const { OPEN, CLOSED, OPENING, CLOSING, STOPPED } = CurrentDoor;

function sensors(partial: Partial<GateDoorSensors>): GateDoorSensors {
  return {
    isOpen: false,
    isClosed: false,
    openLimitStable: false,
    closedLimitStable: false,
    openLimitReleased: false,
    closedLimitReleased: false,
    closedLimitRising: false,
    isHoldActive: false,
    ...partial,
  };
}

function tick(state: GateDoorTracking, s: Partial<GateDoorSensors>): GateDoorTracking {
  return reconcileGateDoorState(state, sensors(s));
}

function assertDoor(
  state: GateDoorTracking,
  current: number,
  target: number,
  label: string,
): void {
  assert.strictEqual(state.currentState, current, `${label} current`);
  assert.strictEqual(state.targetState, target, `${label} target`);
}

// --- Open from closed: stay CLOSED until origin released, then OPENING, then OPEN ---

let state = beginMotionTracking('opening', CLOSED);
assertDoor(state, CLOSED, TargetDoor.OPEN, 'open command');

state = tick(state, { isClosed: true, closedLimitStable: true });
assertDoor(state, CLOSED, TargetDoor.OPEN, 'just started, closed limit still made');
assert.strictEqual(state.pendingMotion, 'opening', 'pending stays opening on origin');

state = tick(state, { closedLimitReleased: false });
assertDoor(state, CLOSED, TargetDoor.OPEN, 'closed just released, not yet 400ms');
assert.strictEqual(state.hasLeftOrigin, true);

state = tick(state, { closedLimitReleased: true });
assertDoor(state, OPENING, TargetDoor.OPEN, 'opening after origin released 400ms');
assert.strictEqual(state.pendingMotion, 'opening');

state = tick(state, { closedLimitReleased: true });
assertDoor(state, OPENING, TargetDoor.OPEN, 'still opening mid-travel');

state = tick(state, { isOpen: true, openLimitStable: true, closedLimitReleased: true });
assertDoor(state, OPEN, TargetDoor.OPEN, 'open limit held → Open');
assert.strictEqual(state.pendingMotion, null);

// --- Close from open: CLOSING during travel, CLOSED on stable close limit ---

state = beginMotionTracking('closing', OPEN);
state = tick(state, { isOpen: true, openLimitStable: true });
assertDoor(state, OPEN, TargetDoor.CLOSED, 'just started close, open limit still made');
assert.strictEqual(state.pendingMotion, 'closing');

state = tick(state, { openLimitReleased: true });
assertDoor(state, CLOSING, TargetDoor.CLOSED, 'closing after open limit released');

state = tick(state, { isClosed: true, closedLimitStable: true, openLimitReleased: true });
assertDoor(state, CLOSED, TargetDoor.CLOSED, 'close limit held → Closed');
assert.strictEqual(state.pendingMotion, null);

// --- Hardware auto-close while Target is still OPEN (fully opened, then SEA photocell) ---

state = idleTracking(OPEN, TargetDoor.OPEN);
state = tick(state, {});
assertDoor(state, CLOSING, TargetDoor.CLOSED, 'left open limit with Target OPEN → Closing');
assert.strictEqual(state.pendingMotion, 'closing');

state = tick(state, { openLimitReleased: true });
assertDoor(state, CLOSING, TargetDoor.CLOSED, 'auto-close travel stays Closing');

state = tick(state, {
  isClosed: true,
  closedLimitStable: true,
  openLimitReleased: true,
  closedLimitRising: true,
});
assertDoor(state, CLOSED, TargetDoor.CLOSED, 'auto-close close-limit held → Closed not Opening');
assert.strictEqual(state.pendingMotion, null);

// --- Drive-through reverse during Opening (never reached open limit) ---

state = beginMotionTracking('opening', CLOSED);
state = tick(state, { closedLimitReleased: true });
assertDoor(state, OPENING, TargetDoor.OPEN, 'drive-through still Opening while travelling open');

state = tick(state, { closedLimitRising: true, isClosed: true });
assertDoor(state, CLOSING, TargetDoor.CLOSED, 'closed limit remakes → Closing');
assert.strictEqual(state.pendingMotion, 'closing');

state = tick(state, { isClosed: true, closedLimitStable: true, openLimitReleased: true });
assertDoor(state, CLOSED, TargetDoor.CLOSED, 'drive-through close-limit held → Closed');

// Target still OPEN (no HomeKit Close): stable close limit must not leave Current OPENING
state = beginMotionTracking('opening', CLOSED);
state = tick(state, { closedLimitReleased: true });
assertDoor(state, OPENING, TargetDoor.OPEN, 'opening with Target OPEN');
state = tick(state, { isClosed: true, closedLimitStable: true });
assertDoor(state, CLOSED, TargetDoor.CLOSED, 'SEA auto-close, Target was OPEN, close limit held');

// --- Mid-travel reverse (HomeKit Close while Opening): keep Closing until close limit ---

state = beginMotionTracking('opening', CLOSED);
state = tick(state, { closedLimitReleased: true });
assertDoor(state, OPENING, TargetDoor.OPEN, 'opening before reverse');

state = beginMotionTracking('closing', state.currentState);
assert.strictEqual(state.pendingMotion, 'closing');
state = tick(state, { openLimitReleased: true });
assertDoor(state, CLOSING, TargetDoor.CLOSED, 'HomeKit reverse mid-open reports Closing');

state = tick(state, { isClosed: true, closedLimitStable: true, openLimitReleased: true });
assertDoor(state, CLOSED, TargetDoor.CLOSED, 'reverse completes at close limit');

// --- Stable limits when idle ---

state = idleTracking(STOPPED, TargetDoor.OPEN);
state = tick(state, { isClosed: true, closedLimitStable: true });
assertDoor(state, CLOSED, TargetDoor.CLOSED, 'idle closed limit → Closed');

state = idleTracking(STOPPED, TargetDoor.CLOSED);
state = tick(state, { isOpen: true, openLimitStable: true });
assertDoor(state, OPEN, TargetDoor.OPEN, 'idle open limit → Open');

// --- Debounce: raw limit not yet stable keeps prior state ---

state = idleTracking(OPENING, TargetDoor.OPEN);
state = tick(state, { isOpen: true, openLimitStable: false });
assertDoor(state, OPENING, TargetDoor.OPEN, 'raw open limit not stable yet');

state = idleTracking(CLOSING, TargetDoor.CLOSED);
state = tick(state, { isClosed: true, closedLimitStable: false });
assertDoor(state, CLOSING, TargetDoor.CLOSED, 'raw closed limit not stable yet');

// --- Neither limit with no pending and not leaving OPEN is STOPPED ---

state = idleTracking(CLOSED, TargetDoor.CLOSED);
state = tick(state, {});
assertDoor(state, STOPPED, TargetDoor.CLOSED, 'neither limit idle → Stopped');

// --- Hold ---

state = beginMotionTracking('opening', CLOSED);
state = tick(state, { isHoldActive: true, closedLimitReleased: true });
assert.strictEqual(state.currentState, STOPPED, 'hold → Stopped');
assert.strictEqual(state.pendingMotion, null);

// --- Timestamp helpers ---

let stamps = {
  openLimitActiveSince: null as number | null,
  closedLimitActiveSince: null as number | null,
  openLimitInactiveSince: null as number | null,
  closedLimitInactiveSince: null as number | null,
};
stamps = updateLimitHoldTimestamps(stamps, false, true, 1000);
assert.strictEqual(stamps.closedLimitActiveSince, 1000);
assert.ok(!isLimitStable(stamps.closedLimitActiveSince, 1300));
assert.ok(isLimitStable(stamps.closedLimitActiveSince, 1400));
stamps = updateLimitHoldTimestamps(stamps, false, false, 1500);
assert.strictEqual(stamps.closedLimitActiveSince, null);
assert.ok(!isLimitReleased(stamps.closedLimitInactiveSince, 1800));
assert.ok(isLimitReleased(stamps.closedLimitInactiveSince, 1900));
