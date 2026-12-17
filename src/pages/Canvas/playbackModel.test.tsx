import {
  formatHistory,
  generateHistory,
  minimizeFailingCommands,
  PlaybackCommand,
  STORY_CATALOG,
  summarizeModelCoverage,
} from './playbackModel';
import {
  formatCounterexample,
  reproduceAndMinimize,
  runHistoryAgainstAdapter,
  RunnerOptions,
} from './playbackModelRunner';

export const BASELINE_SEEDS: readonly number[] = Array.from(
  { length: 25 },
  (_, index) => 1001 + index,
);

const assertHistoryMatchesModel = (
  initialStoryId: string,
  commands: readonly PlaybackCommand[],
  seed = 0,
  options: RunnerOptions = {},
) => {
  const history = { seed, initialStoryId, commands };
  const result = runHistoryAgainstAdapter(
    history,
    STORY_CATALOG,
    10000,
    options,
  );
  if (!result.passed) {
    const ce =
      options.bypassAriaDisabledOnPlay || options.bypassAriaDisabledOnStop
        ? null
        : reproduceAndMinimize(history, STORY_CATALOG);
    if (ce) {
      throw new Error(formatCounterexample(ce));
    }
    throw new Error(
      `History failed (${formatHistory(history)}) at step ${
        result.mismatch ? result.mismatch.stepIndex + 1 : -1
      }: ${result.mismatch ? result.mismatch.reason : 'unknown'}`,
    );
  }
  return result;
};

describe('StoryMonitor model-based playback verification', () => {
  it('verifies hide-first-card -> play -> switch-story -> advance-past-old-deadline before 0ms tick', () => {
    const result = assertHistoryMatchesModel('s3', [
      { type: 'seek', actionId: 1 },
      { type: 'skip', actionId: 1 },
      { type: 'play' },
      { type: 'switchStory', storyId: 's1' },
      { type: 'advance', ms: 6000 },
      { type: 'fireStaleCallbacks' },
    ]);

    expect(result.finalActual.storyId).toBe('s1');
    expect(result.finalActual.selectedActionId).toBe(3);
    expect(result.finalActual.isPlaying).toBe(false);
    expect(result.finalActual.elapsedTime).toBe(-1);
    expect(result.finalActual.completionCount).toBe(0);
    expect(result.staleCallbacksFired).toBeGreaterThan(0);
  });

  it('verifies hide-first-card -> play -> advance(0ms) -> switch-story -> advance-past-old-deadline', () => {
    const result = assertHistoryMatchesModel('s3', [
      { type: 'seek', actionId: 1 },
      { type: 'skip', actionId: 1 },
      { type: 'play' },
      { type: 'advance', ms: 0 },
      { type: 'advance', ms: 400 },
      { type: 'switchStory', storyId: 's2' },
      { type: 'advance', ms: 6000 },
      { type: 'fireStaleCallbacks' },
    ]);

    expect(result.finalActual.storyId).toBe('s2');
    expect(result.finalActual.selectedActionId).toBe(4);
    expect(result.finalActual.isPlaying).toBe(false);
    expect(result.finalActual.elapsedTime).toBe(-1);
    expect(result.finalActual.completionCount).toBe(0);
    expect(result.staleCallbacksFired).toBeGreaterThan(0);
  });

  it('verifies pause/resume, stop cancellation, unmount isolation, and single completion per finished run', () => {
    const result = assertHistoryMatchesModel('s5', [
      { type: 'seek', actionId: 1 },
      { type: 'play' },
      { type: 'advance', ms: 10 },
      { type: 'seek', actionId: 1 },
      { type: 'play' },
      { type: 'advance', ms: 0 },
      { type: 'switchStory', storyId: 's1' },
      { type: 'seek', actionId: 1 },
      { type: 'play' },
      { type: 'advance', ms: 400 },
      { type: 'pause' },
      { type: 'advance', ms: 5000 },
      { type: 'fireStaleCallbacks' },
      { type: 'resume' },
      { type: 'advance', ms: 200 },
      { type: 'stop' },
      { type: 'advance', ms: 5000 },
      { type: 'fireStaleCallbacks' },
      { type: 'play' },
      { type: 'advance', ms: 400 },
      { type: 'unmount' },
      { type: 'advance', ms: 6000 },
      { type: 'fireStaleCallbacks' },
    ]);

    expect(result.finalActual.mounted).toBe(false);
    expect(result.finalActual.selectedActionId).toBe(1);
    expect(result.finalActual.completionCount).toBe(2);
    expect(result.staleCallbacksFired).toBeGreaterThan(0);
  });

  it('minimizes failing command sequences deterministically', () => {
    const commands: readonly PlaybackCommand[] = [
      { type: 'advance', ms: 100 },
      { type: 'seek', actionId: 1 },
      { type: 'advance', ms: 200 },
      { type: 'play' },
      { type: 'advance', ms: 300 },
      { type: 'pause' },
      { type: 'stop' },
    ];
    const minimized = minimizeFailingCommands(
      commands,
      (candidate) =>
        candidate.some((c) => c.type === 'play') &&
        candidate.some((c) => c.type === 'pause'),
    );

    expect(minimized).toEqual([{ type: 'play' }, { type: 'pause' }]);
  });

  it('F1: hiding the only remaining future card mid-play stops without logging completeStory', () => {
    const first = assertHistoryMatchesModel('s1', [
      { type: 'seek', actionId: 1 },
      { type: 'skip', actionId: 2 },
      { type: 'play' },
      { type: 'advance', ms: 400 },
      { type: 'skip', actionId: 3 },
      { type: 'advance', ms: 3000 },
      { type: 'fireStaleCallbacks' },
    ]);
    expect(first.finalActual.isPlaying).toBe(false);
    expect(first.finalActual.completionCount).toBe(0);

    const afterAdvance = assertHistoryMatchesModel('s1', [
      { type: 'seek', actionId: 1 },
      { type: 'play' },
      { type: 'advance', ms: 1000 },
      { type: 'advance', ms: 400 },
      { type: 'skip', actionId: 3 },
      { type: 'advance', ms: 3000 },
      { type: 'fireStaleCallbacks' },
    ]);
    expect(afterAdvance.finalActual.selectedActionId).toBe(2);
    expect(afterAdvance.finalActual.isPlaying).toBe(false);
    expect(afterAdvance.finalActual.completionCount).toBe(0);
  });

  it('F2: hiding the selected card while paused clears elapsedTime on displacement', () => {
    const result = assertHistoryMatchesModel('s1', [
      { type: 'seek', actionId: 2 },
      { type: 'play' },
      { type: 'advance', ms: 400 },
      { type: 'pause' },
      { type: 'skip', actionId: 2 },
      { type: 'play' },
      { type: 'advance', ms: 999 },
      { type: 'advance', ms: 1 },
    ]);

    expect(result.finalActual.selectedActionId).toBe(3);
    expect(result.finalActual.elapsedTime).toBe(-1);
    expect(result.finalActual.completionCount).toBe(1);
  });

  it('F2 (seed 1014): full generated history passes on paused hide-selected-first-card', () => {
    const history = generateHistory(1014, STORY_CATALOG);
    const result = assertHistoryMatchesModel(
      history.initialStoryId,
      history.commands,
      history.seed,
    );

    expect(result.passed).toBe(true);
    expect(result.stepsExecuted).toBe(history.commands.length);
  });

  it('F3: hiding a past card after auto-advance keeps the actual cursor', () => {
    const result = assertHistoryMatchesModel('s1', [
      { type: 'seek', actionId: 1 },
      { type: 'play' },
      { type: 'advance', ms: 1000 },
      { type: 'skip', actionId: 1 },
      { type: 'advance', ms: 2000 },
    ]);

    expect(result.finalActual.selectedActionId).toBe(3);
    expect(result.finalActual.isPlaying).toBe(false);
    expect(result.finalActual.completionCount).toBe(1);
  });

  it('F4: hiding an intermediate future card mid-play preserves elapsed time across reschedule and pause/resume', () => {
    const direct = assertHistoryMatchesModel('s1', [
      { type: 'seek', actionId: 1 },
      { type: 'play' },
      { type: 'advance', ms: 400 },
      { type: 'skip', actionId: 2 },
      { type: 'advance', ms: 600 },
    ]);
    expect(direct.finalActual.selectedActionId).toBe(3);
    expect(direct.finalActual.isPlaying).toBe(false);
    expect(direct.finalActual.completionCount).toBe(1);

    const withPauseResume = assertHistoryMatchesModel('s1', [
      { type: 'seek', actionId: 1 },
      { type: 'play' },
      { type: 'advance', ms: 400 },
      { type: 'skip', actionId: 2 },
      { type: 'advance', ms: 200 },
      { type: 'pause' },
      { type: 'advance', ms: 2000 },
      { type: 'resume' },
      { type: 'advance', ms: 399 },
      { type: 'advance', ms: 1 },
    ]);
    expect(withPauseResume.finalActual.selectedActionId).toBe(3);
    expect(withPauseResume.finalActual.isPlaying).toBe(false);
    expect(withPauseResume.finalActual.completionCount).toBe(1);
  });

  it('F5: synthetic DOM clicks on disabled Play and Stop are guarded in JS', () => {
    const play = assertHistoryMatchesModel('s1', [{ type: 'play' }], 0, {
      bypassAriaDisabledOnPlay: true,
    });

    expect(play.finalActual.selectedActionId).toBe(3);
    expect(play.finalActual.isPlaying).toBe(false);
    expect(play.finalActual.completionCount).toBe(0);
    expect(play.finalActual.playCount).toBe(0);

    const stop = assertHistoryMatchesModel('s1', [{ type: 'stop' }], 0, {
      bypassAriaDisabledOnStop: true,
    });

    expect(stop.finalActual.isPlaying).toBe(false);
    expect(stop.finalActual.elapsedTime).toBe(-1);
    expect(stop.finalActual.completionCount).toBe(0);
    expect(stop.finalActual.stopCount).toBe(0);
  });

  it('verifies all 25/25 deterministic generated command histories (seeds 1001..1025)', () => {
    const histories = BASELINE_SEEDS.map((seed) =>
      generateHistory(seed, STORY_CATALOG),
    );
    const coverage = summarizeModelCoverage(histories, STORY_CATALOG);

    const failures: string[] = [];
    const totalStaleCallbacks = histories.reduce((acc, history) => {
      const result = runHistoryAgainstAdapter(history, STORY_CATALOG);
      if (!result.passed) {
        const ce = reproduceAndMinimize(history, STORY_CATALOG);
        failures.push(
          ce
            ? formatCounterexample(ce)
            : `Unminimized failure: ${formatHistory(history)}`,
        );
      }
      return acc + result.staleCallbacksFired;
    }, 0);

    if (failures.length > 0) {
      throw new Error(
        `Found ${failures.length} failing histories:\n\n${failures.join(
          '\n\n',
        )}`,
      );
    }

    expect(coverage.histories).toBe(25);
    expect(coverage.totalSteps).toBeGreaterThan(500);
    expect(coverage.commandCounts.play).toBeGreaterThan(0);
    expect(coverage.commandCounts.pause).toBeGreaterThan(0);
    expect(coverage.commandCounts.resume).toBeGreaterThan(0);
    expect(coverage.commandCounts.stop).toBeGreaterThan(0);
    expect(coverage.commandCounts.seek).toBeGreaterThan(0);
    expect(coverage.commandCounts.skip).toBeGreaterThan(0);
    expect(coverage.commandCounts.switchStory).toBeGreaterThan(0);
    expect(coverage.commandCounts.unmount).toBeGreaterThan(0);
    expect(coverage.commandCounts.advance).toBeGreaterThan(0);
    expect(coverage.commandCounts.fireStaleCallbacks).toBeGreaterThan(0);
    expect(coverage.completedRuns).toBeGreaterThan(0);
    expect(coverage.cancelledTimers).toBeGreaterThan(0);
    expect(coverage.advancesPastCancelledDeadlines).toBeGreaterThan(0);
    expect(totalStaleCallbacks).toBeGreaterThan(0);
    expect(coverage.visitedAbstractStates.length).toBeGreaterThanOrEqual(6);
  });
});
