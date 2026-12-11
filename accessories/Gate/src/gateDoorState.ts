/**
 * HomeKit garage Current/Target reconciliation from SEA limit inputs.
 * HAP CurrentDoorState: 0 OPEN, 1 CLOSED, 2 OPENING, 3 CLOSING, 4 STOPPED.
 * HAP TargetDoorState: 0 OPEN, 1 CLOSED.
 */

export const POLL_INTERVAL_MS = 500;
/** Limits must stay active-HIGH continuously before OPEN/CLOSED is reported. */
export const LIMIT_STABLE_HOLD_MS = 400;
/** Origin limit must stay inactive continuously before OPENING/CLOSING is reported. */
export const LIMIT_RELEASE_HOLD_MS = 400;

export const CurrentDoor = {
  OPEN: 0,
  CLOSED: 1,
  OPENING: 2,
  CLOSING: 3,
  STOPPED: 4,
} as const;

export const TargetDoor = {
  OPEN: 0,
  CLOSED: 1,
} as const;

export type MotionDir = 'opening' | 'closing';

export interface GateDoorTracking {
  pendingMotion: MotionDir | null;
  /** Origin was inactive for LIMIT_RELEASE_HOLD_MS during this motion (shows OPENING/CLOSING). */
  hasReleasedOriginLimit: boolean;
  /** Origin was inactive for at least one poll during this motion (detects auto-close remake). */
  hasLeftOrigin: boolean;
  reversingMotion: boolean;
  currentState: number;
  targetState: number;
}

export interface GateDoorSensors {
  isOpen: boolean;
  isClosed: boolean;
  openLimitStable: boolean;
  closedLimitStable: boolean;
  openLimitReleased: boolean;
  closedLimitReleased: boolean;
  closedLimitRising: boolean;
  isHoldActive: boolean;
}

export interface LimitHoldTimestamps {
  openLimitActiveSince: number | null;
  closedLimitActiveSince: number | null;
  openLimitInactiveSince: number | null;
  closedLimitInactiveSince: number | null;
}

export function idleTracking(currentState: number, targetState: number): GateDoorTracking {
  return {
    pendingMotion: null,
    hasReleasedOriginLimit: false,
    hasLeftOrigin: false,
    reversingMotion: false,
    currentState,
    targetState,
  };
}

export function beginMotionTracking(
  direction: MotionDir,
  currentState: number,
): GateDoorTracking {
  return {
    pendingMotion: direction,
    hasReleasedOriginLimit: false,
    hasLeftOrigin: false,
    reversingMotion: false,
    currentState,
    targetState: direction === 'opening' ? TargetDoor.OPEN : TargetDoor.CLOSED,
  };
}

export function updateLimitHoldTimestamps(
  stamps: LimitHoldTimestamps,
  isOpenActive: boolean,
  isClosedActive: boolean,
  now: number,
): LimitHoldTimestamps {
  return {
    openLimitActiveSince: isOpenActive ? (stamps.openLimitActiveSince ?? now) : null,
    openLimitInactiveSince: isOpenActive ? null : (stamps.openLimitInactiveSince ?? now),
    closedLimitActiveSince: isClosedActive ? (stamps.closedLimitActiveSince ?? now) : null,
    closedLimitInactiveSince: isClosedActive ? null : (stamps.closedLimitInactiveSince ?? now),
  };
}

export function isLimitStable(activeSince: number | null, now: number): boolean {
  return activeSince !== null && (now - activeSince) >= LIMIT_STABLE_HOLD_MS;
}

export function isLimitReleased(inactiveSince: number | null, now: number): boolean {
  return inactiveSince !== null && (now - inactiveSince) >= LIMIT_RELEASE_HOLD_MS;
}

function originReleasedFor(direction: MotionDir, sensors: GateDoorSensors): boolean {
  return direction === 'opening' ? sensors.closedLimitReleased : sensors.openLimitReleased;
}

/**
 * Current state while a commanded (or inferred) motion is in progress.
 * Does not lock OPENING/CLOSING against hardware auto-reverse.
 */
export function resolvePendingMotionCurrent(
  direction: MotionDir,
  sensors: GateDoorSensors,
  tracking: Pick<GateDoorTracking, 'hasReleasedOriginLimit' | 'hasLeftOrigin' | 'reversingMotion'>,
): Pick<GateDoorTracking, 'currentState' | 'hasReleasedOriginLimit' | 'hasLeftOrigin' | 'reversingMotion'> {
  const { OPEN, CLOSED, OPENING, CLOSING } = CurrentDoor;
  const { isOpen, isClosed, openLimitStable, closedLimitStable } = sensors;
  const motion = direction === 'opening' ? OPENING : CLOSING;
  const originRest = direction === 'opening' ? CLOSED : OPEN;
  const reverseMotion = direction === 'opening' ? CLOSING : OPENING;
  let { hasReleasedOriginLimit, hasLeftOrigin, reversingMotion } = tracking;

  const originActive = direction === 'opening' ? isClosed : isOpen;
  const originReleased = originReleasedFor(direction, sensors);
  if (!originActive) {
    hasLeftOrigin = true;
  }

  // Destination of this command.
  if (direction === 'opening' && openLimitStable && !closedLimitStable) {
    return { currentState: OPEN, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
  }
  if (direction === 'closing' && closedLimitStable && !openLimitStable) {
    return { currentState: CLOSED, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
  }

  // Opposite stable limit: hardware auto-close (or auto-open) after leaving origin.
  // Do not take this on a still-made origin at the start of the command.
  if (hasLeftOrigin || hasReleasedOriginLimit) {
    if (direction === 'opening' && closedLimitStable && !openLimitStable) {
      reversingMotion = true;
      return { currentState: CLOSED, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
    }
    if (direction === 'closing' && openLimitStable && !closedLimitStable) {
      reversingMotion = true;
      return { currentState: OPEN, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
    }
  }

  if (originActive && (direction === 'opening' ? !isOpen : !isClosed)) {
    if (hasLeftOrigin || hasReleasedOriginLimit) {
      reversingMotion = true;
      if (direction === 'opening' && closedLimitStable) {
        return { currentState: CLOSED, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
      }
      if (direction === 'closing' && openLimitStable) {
        return { currentState: OPEN, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
      }
      return { currentState: reverseMotion, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
    }
    return { currentState: originRest, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
  }

  if (!isOpen && !isClosed) {
    if (reversingMotion) {
      return { currentState: reverseMotion, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
    }
    if (hasReleasedOriginLimit || originReleased) {
      hasReleasedOriginLimit = true;
      return { currentState: motion, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
    }
    return { currentState: originRest, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
  }

  if (hasReleasedOriginLimit || originReleased) {
    hasReleasedOriginLimit = true;
    return { currentState: motion, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
  }
  return { currentState: originRest, hasReleasedOriginLimit, hasLeftOrigin, reversingMotion };
}

/**
 * One 500ms poll: map limits + pending motion onto Current/Target.
 *
 * A still-made origin at the start of a command is not idle rest (do not clear pending).
 * A stably held close limit after the origin was left is CLOSED even if Target is still OPEN
 * (SEA photocell auto-close, no HomeKit Close).
 */
export function reconcileGateDoorState(
  tracking: GateDoorTracking,
  sensors: GateDoorSensors,
): GateDoorTracking {
  const { OPEN, CLOSED, OPENING, CLOSING, STOPPED } = CurrentDoor;
  let next: GateDoorTracking = { ...tracking };

  if (next.pendingMotion === 'opening' && !sensors.isClosed) {
    next.hasLeftOrigin = true;
  }
  if (next.pendingMotion === 'closing' && !sensors.isOpen) {
    next.hasLeftOrigin = true;
  }

  if (
    next.pendingMotion === 'opening' &&
    next.hasLeftOrigin &&
    sensors.closedLimitRising &&
    !sensors.isOpen
  ) {
    next.reversingMotion = true;
  }

  const justStartedOpening = next.pendingMotion === 'opening' && !next.hasLeftOrigin;
  const justStartedClosing = next.pendingMotion === 'closing' && !next.hasLeftOrigin;

  if (sensors.isHoldActive) {
    next.currentState = STOPPED;
    if (!sensors.closedLimitStable) {
      next.targetState = TargetDoor.CLOSED;
    }
    return idleTracking(next.currentState, next.targetState);
  }

  // Stable rest wins over pendingMotion, except the origin we have not left yet.
  if (sensors.closedLimitStable && !sensors.openLimitStable && !justStartedOpening) {
    return idleTracking(CLOSED, TargetDoor.CLOSED);
  }
  if (sensors.openLimitStable && !sensors.closedLimitStable && !justStartedClosing) {
    return idleTracking(OPEN, TargetDoor.OPEN);
  }

  if (next.pendingMotion === 'opening') {
    next.targetState = TargetDoor.OPEN;
    const resolved = resolvePendingMotionCurrent('opening', sensors, next);
    next = { ...next, ...resolved };
    if (next.currentState === OPEN) {
      return idleTracking(OPEN, TargetDoor.OPEN);
    }
    if (next.reversingMotion && next.currentState === CLOSING) {
      next.pendingMotion = 'closing';
      next.hasReleasedOriginLimit = false;
      next.hasLeftOrigin = true;
      next.reversingMotion = false;
      next.targetState = TargetDoor.CLOSED;
      return next;
    }
    if (next.reversingMotion && next.currentState === CLOSED) {
      return idleTracking(CLOSED, TargetDoor.CLOSED);
    }
    return next;
  }

  if (next.pendingMotion === 'closing') {
    next.targetState = TargetDoor.CLOSED;
    const resolved = resolvePendingMotionCurrent('closing', sensors, next);
    next = { ...next, ...resolved };
    if (next.currentState === CLOSED) {
      return idleTracking(CLOSED, TargetDoor.CLOSED);
    }
    if (next.reversingMotion && next.currentState === OPENING) {
      next.pendingMotion = 'opening';
      next.hasReleasedOriginLimit = false;
      next.hasLeftOrigin = true;
      next.reversingMotion = false;
      next.targetState = TargetDoor.OPEN;
      return next;
    }
    if (next.reversingMotion && next.currentState === OPEN) {
      return idleTracking(OPEN, TargetDoor.OPEN);
    }
    return next;
  }

  // SEA auto-close: left the open limit while Target is still OPEN (no HomeKit Close).
  if (
    !sensors.isOpen &&
    !sensors.isClosed &&
    tracking.currentState === OPEN &&
    tracking.targetState === TargetDoor.OPEN
  ) {
    return {
      pendingMotion: 'closing',
      hasReleasedOriginLimit: true,
      hasLeftOrigin: true,
      reversingMotion: false,
      currentState: CLOSING,
      targetState: TargetDoor.CLOSED,
    };
  }

  if (!sensors.isOpen && !sensors.isClosed) {
    next.currentState = STOPPED;
    return next;
  }
  if (sensors.isOpen && sensors.isClosed) {
    next.currentState = STOPPED;
    return next;
  }
  // Single limit active but not yet stable: retain current state (debounce).
  return next;
}
