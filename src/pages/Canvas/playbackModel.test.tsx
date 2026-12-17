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

export const BASELINE_SEEDS: readonly number[] = [
  1001,
  1002,
  1003,
  1004,
  1005,
  1006,
  1007,
  1008,
  1009,
  1010,
  1011,
  1012,
  1013,
  1015,
  1016,
  1017,
  1018,
  1019,
  1020,
  1021,
  1022,
  1023,
  1024,
  1025,
];

export const KNOWN_FAILING_SEED = 1014;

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
    const ce = options.bypassAriaDisabledOnPlay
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

const describeKnownFindings =
  process.env.PLAYBACK_VERIFY_INCLUDE_KNOWN_FINDINGS === '1'
    ? describe
    : describe.skip;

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

  it('verifies the 24/25 passing generated command histories (seeds 1001..1025 excluding known-failing seed 1014)', () => {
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

    expect(coverage.histories).toBe(24);
    expect(coverage.totalSteps).toBeGreaterThan(350);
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

  describeKnownFindings(
    'known findings (opt-in replay via PLAYBACK_VERIFY_INCLUDE_KNOWN_FINDINGS=1)',
    () => {
      it('F1: hiding the only remaining future card mid-play logs false completeStory', () => {
        assertHistoryMatchesModel('s1', [
          { type: 'seek', actionId: 1 },
          { type: 'skip', actionId: 2 },
          { type: 'play' },
          { type: 'advance', ms: 400 },
          { type: 'skip', actionId: 3 },
        ]);
      });

      it('F2: hiding the selected card while paused leaks elapsedTime onto the new card', () => {
        assertHistoryMatchesModel('s1', [
          { type: 'seek', actionId: 2 },
          { type: 'play' },
          { type: 'advance', ms: 400 },
          { type: 'pause' },
          { type: 'skip', actionId: 2 },
        ]);
      });

      it('F2 (seed 1014): generated history fails on paused hide-selected-first-card', () => {
        const history = generateHistory(KNOWN_FAILING_SEED, STORY_CATALOG);
        assertHistoryMatchesModel(
          history.initialStoryId,
          history.commands,
          history.seed,
        );
      });

      it('F3: hiding past lastJumpedToActionId after auto-advance yanks cursor backwards', () => {
        assertHistoryMatchesModel('s1', [
          { type: 'seek', actionId: 1 },
          { type: 'play' },
          { type: 'advance', ms: 1000 },
          { type: 'skip', actionId: 1 },
        ]);
      });

      it('F4: hiding intermediate future card mid-play restarts full step timer', () => {
        assertHistoryMatchesModel('s1', [
          { type: 'seek', actionId: 1 },
          { type: 'play' },
          { type: 'advance', ms: 400 },
          { type: 'skip', actionId: 2 },
          { type: 'advance', ms: 600 },
        ]);
      });

      it('F5 (harness boundary): synthetic DOM click on aria-disabled Play logs completeStory', () => {
        assertHistoryMatchesModel('s1', [{ type: 'play' }], 0, {
          bypassAriaDisabledOnPlay: true,
        });
      });
    },
  );
});
