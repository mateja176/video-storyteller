import { initialElapsedTime } from './CanvasContext';
import {
  canStopPlayback,
  computePausedElapsedMs,
  computeRemainingDelayMs,
  getLastActiveActionId,
  getNextActiveActionId,
  getNormalizedElapsedMs,
  getStepDurationMs,
  isPausedElapsed,
  isPlaybackStopped,
  planPlaybackStep,
  PlaybackTimeline,
  selectPlaybackCursor,
  STOPPED_ELAPSED_MS,
} from './playback';

const makeTimeline = (
  currentStateIndex: number,
  overrides: Partial<PlaybackTimeline> = {},
): PlaybackTimeline => ({
  stagedActionIds: [0, 1, 2, 3],
  skippedActionIds: [],
  durations: [1000, 2000, 0],
  currentStateIndex,
  ...overrides,
});

describe('playback pure timing and active-action selection', () => {
  it('matches CanvasContext initialElapsedTime sentinel', () => {
    expect(STOPPED_ELAPSED_MS).toBe(initialElapsedTime);
  });

  describe('initial and terminal positions', () => {
    it('uses a 0ms delay at @@INIT without reading the last duration when an active card remains', () => {
      const timeline = makeTimeline(0, {
        skippedActionIds: [1],
        durations: [1000, 2000, 5000],
      });
      const selection = selectPlaybackCursor(timeline);

      expect(getStepDurationMs(timeline)).toBe(0);
      expect(selection.isInitialPosition).toBe(true);
      expect(selection.isCurrentActionActive).toBe(true);
      expect(selection.currentActionId).toBe(0);
      expect(selection.nextActiveActionId).toBe(2);
      expect(selection.currentDurationMs).toBe(0);
      expect(selection.canPlay).toBe(true);
      expect(
        planPlaybackStep({
          isPlaying: true,
          selection,
          elapsedTime: STOPPED_ELAPSED_MS,
          isResetting: false,
        }),
      ).toEqual({
        type: 'schedule',
        nextActiveActionId: 2,
        delayMs: 0,
      });
    });

    it('disables playback and stops without completing when all cards are skipped at @@INIT', () => {
      const selection = selectPlaybackCursor(
        makeTimeline(0, {
          skippedActionIds: [1, 2, 3],
          durations: [1000, 2000, 5000],
        }),
      );

      expect(selection.isInitialPosition).toBe(true);
      expect(selection.activeActionIds).toEqual([]);
      expect(selection.nextActiveActionId).toBeUndefined();
      expect(selection.lastActiveActionId).toBe(-1);
      expect(selection.canPlay).toBe(false);
      expect(
        planPlaybackStep({
          isPlaying: true,
          selection,
          elapsedTime: STOPPED_ELAPSED_MS,
          isResetting: false,
        }),
      ).toEqual({ type: 'stop' });
    });

    it('rejects out-of-range negative indices cleanly', () => {
      const timeline = makeTimeline(-1, { durations: [1000, 2000, 5000] });
      const selection = selectPlaybackCursor(timeline);

      expect(getStepDurationMs(timeline)).toBeUndefined();
      expect(selection.currentActionId).toBeUndefined();
      expect(selection.currentDurationMs).toBeUndefined();
      expect(selection.canPlay).toBe(false);
      expect(
        planPlaybackStep({
          isPlaying: true,
          selection,
          elapsedTime: STOPPED_ELAPSED_MS,
          isResetting: false,
        }),
      ).toEqual({ type: 'stop' });
    });

    it('disables playback and completes cleanly at the terminal action', () => {
      const selection = selectPlaybackCursor(makeTimeline(3));

      expect(selection.isInitialPosition).toBe(false);
      expect(selection.isCurrentActionActive).toBe(true);
      expect(selection.nextActiveActionId).toBeUndefined();
      expect(selection.lastActiveActionId).toBe(3);
      expect(selection.canPlay).toBe(false);
      expect(
        planPlaybackStep({
          isPlaying: true,
          selection,
          elapsedTime: STOPPED_ELAPSED_MS,
          isResetting: false,
        }),
      ).toEqual({ type: 'complete', lastActiveActionId: 3 });
    });

    it('handles an empty story containing only @@INIT', () => {
      const selection = selectPlaybackCursor({
        stagedActionIds: [0],
        skippedActionIds: [],
        durations: [],
        currentStateIndex: 0,
      });

      expect(selection.editableActionIds).toEqual([]);
      expect(selection.activeActionIds).toEqual([]);
      expect(selection.nextActiveActionId).toBeUndefined();
      expect(selection.lastActiveActionId).toBe(-1);
      expect(selection.currentDurationMs).toBe(0);
      expect(selection.canPlay).toBe(false);
      expect(
        planPlaybackStep({
          isPlaying: true,
          selection,
          elapsedTime: STOPPED_ELAPSED_MS,
          isResetting: false,
        }),
      ).toEqual({ type: 'stop' });
    });

    it('stops cleanly instead of hanging when a duration entry is missing', () => {
      const selection = selectPlaybackCursor(
        makeTimeline(2, { durations: [1000] }),
      );

      expect(selection.currentDurationMs).toBeUndefined();
      expect(selection.canPlay).toBe(false);
      expect(
        planPlaybackStep({
          isPlaying: true,
          selection,
          elapsedTime: STOPPED_ELAPSED_MS,
          isResetting: false,
        }),
      ).toEqual({ type: 'stop' });
    });

    it('clamps negative durations to 0ms and ignores non-finite durations', () => {
      expect(
        getStepDurationMs(makeTimeline(1, { durations: [-1, 2000, 0] })),
      ).toBe(0);
      expect(
        getStepDurationMs(
          makeTimeline(1, { durations: [Number.NaN, 2000, 0] }),
        ),
      ).toBeUndefined();
      expect(
        getStepDurationMs(
          makeTimeline(1, { durations: [Number.POSITIVE_INFINITY, 2000, 0] }),
        ),
      ).toBeUndefined();
    });
  });

  describe('skipped actions', () => {
    it('skips over inactive actions when selecting next and last active action', () => {
      const timeline = makeTimeline(1, { skippedActionIds: [2] });
      const selection = selectPlaybackCursor(timeline);

      expect(getNextActiveActionId(timeline)).toBe(3);
      expect(getLastActiveActionId(timeline)).toBe(3);
      expect(selection.activeActionIds).toEqual([1, 3]);
      expect(selection.canPlay).toBe(true);
      expect(
        planPlaybackStep({
          isPlaying: true,
          selection,
          elapsedTime: STOPPED_ELAPSED_MS,
          isResetting: false,
        }),
      ).toEqual({
        type: 'schedule',
        nextActiveActionId: 3,
        delayMs: 1000,
      });
    });

    it('treats an action followed only by skipped actions as terminal', () => {
      const selection = selectPlaybackCursor(
        makeTimeline(1, { skippedActionIds: [2, 3] }),
      );

      expect(selection.nextActiveActionId).toBeUndefined();
      expect(selection.lastActiveActionId).toBe(1);
      expect(selection.canPlay).toBe(false);
      expect(
        planPlaybackStep({
          isPlaying: true,
          selection,
          elapsedTime: STOPPED_ELAPSED_MS,
          isResetting: false,
        }),
      ).toEqual({ type: 'complete', lastActiveActionId: 1 });
    });

    it('stops without completing when on a terminal action without a real playback advance', () => {
      const selection = selectPlaybackCursor(
        makeTimeline(1, { skippedActionIds: [2, 3] }),
      );

      expect(
        planPlaybackStep({
          isPlaying: true,
          selection,
          elapsedTime: STOPPED_ELAPSED_MS,
          isResetting: false,
          hasAdvanced: false,
        }),
      ).toEqual({ type: 'stop' });
    });

    it('disables playback and stops if the current action itself is skipped', () => {
      const selection = selectPlaybackCursor(
        makeTimeline(2, { skippedActionIds: [2] }),
      );

      expect(selection.isCurrentActionActive).toBe(false);
      expect(selection.canPlay).toBe(false);
      expect(
        planPlaybackStep({
          isPlaying: true,
          selection,
          elapsedTime: STOPPED_ELAPSED_MS,
          isResetting: false,
        }),
      ).toEqual({ type: 'stop' });
    });
  });

  describe('pause at zero, repeat pause/resume, and stop timing', () => {
    it('distinguishes paused at 0ms from stopped (-1 sentinel)', () => {
      const pausedAtZero = computePausedElapsedMs(
        STOPPED_ELAPSED_MS,
        10000,
        10000,
        1000,
      );

      expect(pausedAtZero).toBe(0);
      expect(isPausedElapsed(pausedAtZero)).toBe(true);
      expect(canStopPlayback(false, pausedAtZero)).toBe(true);
      expect(isPlaybackStopped(false, pausedAtZero)).toBe(false);
      expect(computeRemainingDelayMs(1000, pausedAtZero)).toBe(1000);

      expect(isPausedElapsed(STOPPED_ELAPSED_MS)).toBe(false);
      expect(canStopPlayback(false, STOPPED_ELAPSED_MS)).toBe(false);
      expect(isPlaybackStopped(false, STOPPED_ELAPSED_MS)).toBe(true);
      expect(canStopPlayback(true, STOPPED_ELAPSED_MS)).toBe(true);
      expect(getNormalizedElapsedMs(STOPPED_ELAPSED_MS)).toBe(0);
    });

    it('accumulates exact elapsed ms across repeated pause/resume cycles without -1ms drift', () => {
      const afterPause1 = computePausedElapsedMs(
        STOPPED_ELAPSED_MS,
        10000,
        10400,
        1000,
      );
      expect(afterPause1).toBe(400);
      expect(computeRemainingDelayMs(1000, afterPause1)).toBe(600);

      const afterPause2 = computePausedElapsedMs(
        afterPause1,
        15000,
        15250,
        1000,
      );
      expect(afterPause2).toBe(650);
      expect(computeRemainingDelayMs(1000, afterPause2)).toBe(350);

      const afterZeroPause3 = computePausedElapsedMs(
        afterPause2,
        20000,
        20000,
        1000,
      );
      expect(afterZeroPause3).toBe(650);
      expect(computeRemainingDelayMs(1000, afterZeroPause3)).toBe(350);
    });

    it('clamps paused elapsed ms against backwards clocks and duration overshoot', () => {
      expect(computePausedElapsedMs(400, 15000, 14000, 1000)).toBe(400);
      expect(computePausedElapsedMs(400, 15000, 17000, 1000)).toBe(1000);
      expect(computeRemainingDelayMs(1000, 1000)).toBe(0);
      expect(computeRemainingDelayMs(1000, 1500)).toBe(0);
    });

    it('returns idle when not playing and stop when resetting', () => {
      const selection = selectPlaybackCursor(makeTimeline(1));

      expect(
        planPlaybackStep({
          isPlaying: false,
          selection,
          elapsedTime: 400,
          isResetting: false,
        }),
      ).toEqual({ type: 'idle' });

      expect(
        planPlaybackStep({
          isPlaying: true,
          selection,
          elapsedTime: 400,
          isResetting: true,
        }),
      ).toEqual({ type: 'stop' });
    });
  });
});
