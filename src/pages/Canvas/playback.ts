export const STOPPED_ELAPSED_MS = -1;

export interface PlaybackTimeline {
  stagedActionIds: readonly number[];
  skippedActionIds: readonly number[];
  durations: readonly number[];
  currentStateIndex: number;
}

export interface PlaybackSelection {
  editableActionIds: number[];
  activeActionIds: number[];
  currentActionId: number | undefined;
  isInitialPosition: boolean;
  isCurrentActionActive: boolean;
  nextActiveActionId: number | undefined;
  lastActiveActionId: number;
  currentDurationMs: number | undefined;
  canPlay: boolean;
}

export type PlaybackStepSelection = Pick<
  PlaybackSelection,
  | 'isInitialPosition'
  | 'isCurrentActionActive'
  | 'nextActiveActionId'
  | 'lastActiveActionId'
  | 'currentDurationMs'
>;

export type PlaybackStepPlan =
  | { type: 'idle' }
  | {
      type: 'schedule';
      nextActiveActionId: number;
      delayMs: number;
    }
  | {
      type: 'complete';
      lastActiveActionId: number;
    }
  | {
      type: 'stop';
    };

export interface PlaybackStepInput {
  isPlaying: boolean;
  selection: PlaybackStepSelection;
  elapsedTime: number;
  isResetting: boolean;
  hasAdvanced?: boolean;
}

export const getEditableActionIds = (
  stagedActionIds: readonly number[],
): number[] => stagedActionIds.slice(1);

export const getActiveActionIds = (
  stagedActionIds: readonly number[],
  skippedActionIds: readonly number[],
): number[] =>
  getEditableActionIds(stagedActionIds).filter(
    id => !skippedActionIds.includes(id),
  );

export const getStepDurationMs = ({
  durations,
  currentStateIndex,
}: Pick<PlaybackTimeline, 'durations' | 'currentStateIndex'>):
  | number
  | undefined => {
  if (!Number.isInteger(currentStateIndex) || currentStateIndex < 0) {
    return undefined;
  }

  if (currentStateIndex === 0) {
    return 0;
  }

  const durationIndex = currentStateIndex - 1;
  if (durationIndex >= durations.length) {
    return undefined;
  }

  const rawDuration = durations[durationIndex];
  if (!Number.isFinite(rawDuration)) {
    return undefined;
  }

  return Math.max(0, rawDuration);
};

export const getNextActiveActionId = ({
  stagedActionIds,
  skippedActionIds,
  currentStateIndex,
}: Pick<
  PlaybackTimeline,
  'stagedActionIds' | 'skippedActionIds' | 'currentStateIndex'
>): number | undefined => {
  if (!Number.isInteger(currentStateIndex)) {
    return undefined;
  }

  const searchStart = Math.max(1, currentStateIndex + 1);
  return stagedActionIds
    .slice(searchStart)
    .find(id => !skippedActionIds.includes(id));
};

export const getLastActiveActionId = ({
  stagedActionIds,
  skippedActionIds,
}: Pick<PlaybackTimeline, 'stagedActionIds' | 'skippedActionIds'>): number => {
  const activeActionIds = getActiveActionIds(stagedActionIds, skippedActionIds);
  return activeActionIds.length > 0
    ? activeActionIds[activeActionIds.length - 1]
    : -1;
};

export const selectPlaybackCursor = (
  timeline: PlaybackTimeline,
): PlaybackSelection => {
  const editableActionIds = getEditableActionIds(timeline.stagedActionIds);
  const activeActionIds = editableActionIds.filter(
    id => !timeline.skippedActionIds.includes(id),
  );
  const isValidIndex =
    Number.isInteger(timeline.currentStateIndex) &&
    timeline.currentStateIndex >= 0 &&
    timeline.currentStateIndex < timeline.stagedActionIds.length;
  const currentActionId = isValidIndex
    ? timeline.stagedActionIds[timeline.currentStateIndex]
    : undefined;
  const isInitialPosition = timeline.currentStateIndex === 0;
  const isCurrentActionActive =
    currentActionId !== undefined &&
    !timeline.skippedActionIds.includes(currentActionId);
  const nextActiveActionId = getNextActiveActionId(timeline);
  const lastActiveActionId =
    activeActionIds.length > 0
      ? activeActionIds[activeActionIds.length - 1]
      : -1;
  const currentDurationMs = isValidIndex ? getStepDurationMs(timeline) : undefined;
  const canPlay =
    isCurrentActionActive &&
    nextActiveActionId !== undefined &&
    currentDurationMs !== undefined;

  return {
    editableActionIds,
    activeActionIds,
    currentActionId,
    isInitialPosition,
    isCurrentActionActive,
    nextActiveActionId,
    lastActiveActionId,
    currentDurationMs,
    canPlay,
  };
};

export const isPausedElapsed = (elapsedTime: number): boolean =>
  Number.isFinite(elapsedTime) && elapsedTime >= 0;

export const getNormalizedElapsedMs = (elapsedTime: number): number =>
  isPausedElapsed(elapsedTime) ? elapsedTime : 0;

export const canStopPlayback = (
  isPlaying: boolean,
  elapsedTime: number,
): boolean => isPlaying || isPausedElapsed(elapsedTime);

export const isPlaybackStopped = (
  isPlaying: boolean,
  elapsedTime: number,
): boolean => !isPlaying && !isPausedElapsed(elapsedTime);

export const computePausedElapsedMs = (
  elapsedTime: number,
  startedAtMs: number | null,
  nowMs: number,
  stepDurationMs?: number,
): number => {
  const baseElapsed = getNormalizedElapsedMs(elapsedTime);
  const delta =
    startedAtMs !== null &&
    Number.isFinite(startedAtMs) &&
    Number.isFinite(nowMs)
      ? Math.max(0, nowMs - startedAtMs)
      : 0;
  const rawElapsed = baseElapsed + delta;

  if (
    stepDurationMs !== undefined &&
    Number.isFinite(stepDurationMs) &&
    stepDurationMs >= 0
  ) {
    return Math.min(stepDurationMs, rawElapsed);
  }

  return rawElapsed;
};

export const computeRemainingDelayMs = (
  stepDurationMs: number,
  elapsedTime: number,
): number => {
  const safeDuration = Number.isFinite(stepDurationMs)
    ? Math.max(0, stepDurationMs)
    : 0;
  const normalizedElapsed = getNormalizedElapsedMs(elapsedTime);
  return Math.max(0, safeDuration - normalizedElapsed);
};

export const planPlaybackStep = ({
  isPlaying,
  selection,
  elapsedTime,
  isResetting,
  hasAdvanced = true,
}: PlaybackStepInput): PlaybackStepPlan => {
  if (!isPlaying) {
    return { type: 'idle' };
  }

  if (isResetting || !selection.isCurrentActionActive) {
    return { type: 'stop' };
  }

  if (selection.nextActiveActionId === undefined) {
    if (selection.isInitialPosition || !hasAdvanced) {
      return { type: 'stop' };
    }

    return {
      type: 'complete',
      lastActiveActionId: selection.lastActiveActionId,
    };
  }

  if (selection.currentDurationMs === undefined) {
    return { type: 'stop' };
  }

  return {
    type: 'schedule',
    nextActiveActionId: selection.nextActiveActionId,
    delayMs: computeRemainingDelayMs(selection.currentDurationMs, elapsedTime),
  };
};
