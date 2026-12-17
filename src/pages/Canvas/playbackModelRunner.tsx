import { act, fireEvent, render } from '@testing-library/react';
import { Context } from 'App';
import React from 'react';
import { analytics } from 'services';
import {
  CanvasContext,
  initialCanvasContext,
  initialElapsedTime,
  initialStoryState,
  StoryWithId,
} from './CanvasContext';
import DevTools from './DevTools';
import {
  createInitialModelState,
  formatCommand,
  GeneratedHistory,
  minimizeFailingCommands,
  ObservablePlaybackSnapshot,
  PlaybackCommand,
  PlaybackModelState,
  stepPlaybackModel,
  STORY_CATALOG,
  StorySpec,
  toObservableSnapshot,
} from './playbackModel';
import { Action, createSetPosition, store } from './store';
import { ActionCreators } from './utils';

interface LiftedStoreShape {
  dispatch: (action: unknown) => unknown;
  getState: () => {
    currentStateIndex: number;
    stagedActionIds: number[];
    skippedActionIds: number[];
  };
}

const { liftedStore } = (store as unknown) as {
  liftedStore: LiftedStoreShape;
};

interface Cell<T> {
  get: () => T;
  set: (value: T) => void;
}

const createCell = <T extends unknown>(initial: T): Cell<T> => {
  const box = { value: initial };
  return {
    get: () => box.value,
    set: (value: T) => {
      box.value = value; // eslint-disable-line immutable/no-mutation
    },
  };
};

const makeAction = (x: number): Action => createSetPosition({ x, y: 0 });

const toStoryWithId = (spec: StorySpec): StoryWithId => ({
  ...initialStoryState,
  id: spec.id,
  name: `Story ${spec.id}`,
  actions: spec.durations.map((_, index) => makeAction((index + 1) * 10)),
  durations: spec.durations.slice(),
});

interface HarnessState {
  readonly isPlaying: boolean;
  readonly elapsedTime: number;
  readonly totalElapsedTime: number;
  readonly durations: readonly number[];
  readonly currentStoryId: string;
}

interface HarnessProps {
  story: StoryWithId;
  onStateChange: (state: HarnessState) => void;
}

const ModelPlaybackHarness: React.FC<HarnessProps> = ({
  story,
  onStateChange,
}) => {
  const [isPlaying, setIsPlaying] = React.useState(false);
  const [elapsedTime, setElapsedTime] = React.useState(initialElapsedTime);
  const [totalElapsedTime, setTotalElapsedTime] = React.useState(
    initialElapsedTime,
  );
  const [durations, setDurations] = React.useState(story.durations);
  const [storyMonitorState, setStoryMonitorState] = React.useState(
    initialCanvasContext.storyMonitorState,
  );

  React.useEffect(() => {
    onStateChange({
      isPlaying,
      elapsedTime,
      totalElapsedTime,
      durations,
      currentStoryId: story.id,
    });
  }, [
    isPlaying,
    elapsedTime,
    totalElapsedTime,
    durations,
    story.id,
    onStateChange,
  ]);

  const setDeleteAll = React.useCallback(() => {}, []);

  return (
    <Context.Provider value={{ deleteAll: () => {}, setDeleteAll }}>
      <CanvasContext.Provider
        value={{
          ...initialCanvasContext,
          isAuthor: true,
          currentStoryId: story.id,
          currentStory: story,
          storyMonitorState,
          setStoryMonitorState,
          isPlaying,
          setIsPlaying,
          elapsedTime,
          setElapsedTime,
          totalElapsedTime,
          setTotalElapsedTime,
          durations,
          setDurations: ((next: number[]) => setDurations(next)) as any,
        }}
      >
        <DevTools store={store} />
      </CanvasContext.Provider>
    </Context.Provider>
  );
};

interface TrackedTimeout {
  readonly handle: NodeJS.Timeout;
  readonly callback: () => void;
  readonly deadline: number;
  readonly cleared: Cell<boolean>;
  readonly fired: Cell<boolean>;
}

interface VirtualClock {
  readonly getNow: () => number;
  readonly advance: (deltaMs: number) => void;
  readonly fireCancelledCallbacks: () => number;
  readonly restore: () => void;
}

const MAX_CLOCK_HOPS = 64;

const createVirtualClock = (startNow: number): VirtualClock => {
  const nowCell = createCell(startNow);
  const nowSpy = jest
    .spyOn(Date, 'now')
    .mockImplementation(() => nowCell.get());

  const setTimeoutMock = (global.setTimeout as unknown) as jest.Mock;
  const clearTimeoutMock = (global.clearTimeout as unknown) as jest.Mock;
  const origSetTimeoutImpl = setTimeoutMock.getMockImplementation();
  const origClearTimeoutImpl = clearTimeoutMock.getMockImplementation();
  if (!origSetTimeoutImpl || !origClearTimeoutImpl) {
    throw new Error('Expected Jest fake timers to be active');
  }
  const tracked: TrackedTimeout[] = [];

  setTimeoutMock.mockImplementation(
    (
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const safeDelay =
        typeof delay === 'number' && Number.isFinite(delay)
          ? Math.max(0, delay)
          : 0;
      const handle = origSetTimeoutImpl(callback, safeDelay, ...args);
      tracked.push({
        handle,
        callback: () => callback(...args),
        deadline: nowCell.get() + safeDelay,
        cleared: createCell<boolean>(false),
        fired: createCell<boolean>(false),
      });
      return handle;
    },
  );

  clearTimeoutMock.mockImplementation((handle?: NodeJS.Timeout) => {
    tracked.forEach((entry) => {
      if (entry.handle === handle) {
        entry.cleared.set(true);
      }
    });
    return origClearTimeoutImpl(handle);
  });

  const advanceRecursive = (
    endTime: number,
    hopsRemaining: number,
    forceZeroTick: boolean,
  ): void => {
    const pending = tracked.filter(
      (entry) =>
        !entry.cleared.get() && !entry.fired.get() && entry.deadline <= endTime,
    );

    if (pending.length === 0 || hopsRemaining <= 0) {
      const remaining = Math.max(0, endTime - nowCell.get());
      nowCell.set(endTime);
      if (remaining > 0 || forceZeroTick) {
        act(() => {
          jest.advanceTimersByTime(remaining);
        });
      }
      return;
    }

    const nextDeadline = pending.reduce(
      (earliest, entry) =>
        entry.deadline < earliest ? entry.deadline : earliest,
      pending[0].deadline,
    );
    const stepMs = Math.max(0, nextDeadline - nowCell.get());
    const dueNow = pending.filter((entry) => entry.deadline <= nextDeadline);

    nowCell.set(nextDeadline);
    dueNow.forEach((entry) => entry.fired.set(true));
    act(() => {
      jest.advanceTimersByTime(stepMs);
    });

    advanceRecursive(endTime, hopsRemaining - 1, false);
  };

  return {
    getNow: () => nowCell.get(),
    advance: (deltaMs: number) => {
      const safeDelta = Math.max(0, deltaMs);
      advanceRecursive(nowCell.get() + safeDelta, MAX_CLOCK_HOPS, safeDelta === 0);
    },
    fireCancelledCallbacks: () => {
      const cancelled = tracked.filter((entry) => entry.cleared.get());
      cancelled.forEach((entry) => {
        act(() => {
          entry.callback();
        });
      });
      return cancelled.length;
    },
    restore: () => {
      setTimeoutMock.mockImplementation(origSetTimeoutImpl);
      clearTimeoutMock.mockImplementation(origClearTimeoutImpl);
      nowSpy.mockRestore();
    },
  };
};

export interface StepMismatch {
  readonly stepIndex: number;
  readonly command: PlaybackCommand;
  readonly expected: ObservablePlaybackSnapshot;
  readonly actual: ObservablePlaybackSnapshot;
  readonly consoleErrors: readonly string[];
  readonly reason: string;
}

export interface HistoryExecutionResult {
  readonly passed: boolean;
  readonly mismatch: StepMismatch | null;
  readonly stepsExecuted: number;
  readonly staleCallbacksFired: number;
  readonly finalModel: PlaybackModelState;
  readonly finalActual: ObservablePlaybackSnapshot;
}

const snapshotsMatch = (
  expected: ObservablePlaybackSnapshot,
  actual: ObservablePlaybackSnapshot,
): boolean =>
  expected.mounted === actual.mounted &&
  expected.storyId === actual.storyId &&
  expected.selectedActionId === actual.selectedActionId &&
  expected.isPlaying === actual.isPlaying &&
  expected.elapsedTime === actual.elapsedTime &&
  expected.completionCount === actual.completionCount &&
  expected.playCount === actual.playCount &&
  expected.stopCount === actual.stopCount &&
  expected.canPlay === actual.canPlay &&
  expected.canStop === actual.canStop;

const describeMismatch = (
  expected: ObservablePlaybackSnapshot,
  actual: ObservablePlaybackSnapshot,
  consoleErrors: readonly string[],
): string => {
  const diffs: string[] = [];
  if (expected.mounted !== actual.mounted) {
    diffs.push(`mounted expected=${expected.mounted} actual=${actual.mounted}`);
  }
  if (expected.storyId !== actual.storyId) {
    diffs.push(`storyId expected=${expected.storyId} actual=${actual.storyId}`);
  }
  if (expected.selectedActionId !== actual.selectedActionId) {
    diffs.push(
      `selectedActionId expected=${expected.selectedActionId} actual=${actual.selectedActionId}`,
    );
  }
  if (expected.isPlaying !== actual.isPlaying) {
    diffs.push(
      `isPlaying expected=${expected.isPlaying} actual=${actual.isPlaying}`,
    );
  }
  if (expected.elapsedTime !== actual.elapsedTime) {
    diffs.push(
      `elapsedTime expected=${expected.elapsedTime} actual=${actual.elapsedTime}`,
    );
  }
  if (expected.completionCount !== actual.completionCount) {
    diffs.push(
      `completionCount expected=${expected.completionCount} actual=${actual.completionCount}`,
    );
  }
  if (expected.playCount !== actual.playCount) {
    diffs.push(
      `playCount expected=${expected.playCount} actual=${actual.playCount}`,
    );
  }
  if (expected.stopCount !== actual.stopCount) {
    diffs.push(
      `stopCount expected=${expected.stopCount} actual=${actual.stopCount}`,
    );
  }
  if (expected.canPlay !== actual.canPlay) {
    diffs.push(`canPlay expected=${expected.canPlay} actual=${actual.canPlay}`);
  }
  if (expected.canStop !== actual.canStop) {
    diffs.push(`canStop expected=${expected.canStop} actual=${actual.canStop}`);
  }
  if (consoleErrors.length > 0) {
    diffs.push(`consoleErrors=[${consoleErrors.join('; ')}]`);
  }
  return diffs.join(', ');
};

export interface RunnerOptions {
  readonly bypassAriaDisabledOnPlay?: boolean;
  readonly bypassAriaDisabledOnStop?: boolean;
}

export const runHistoryAgainstAdapter = (
  history: GeneratedHistory,
  catalog: readonly StorySpec[] = STORY_CATALOG,
  startNow = 10000,
  options: RunnerOptions = {},
): HistoryExecutionResult => {
  const originalScrollBy = Element.prototype.scrollBy;
  jest.useFakeTimers();
  // eslint-disable-next-line immutable/no-mutation
  Element.prototype.scrollBy = jest.fn();
  liftedStore.dispatch(ActionCreators.reset());

  const clock = createVirtualClock(startNow);
  const consoleErrors: string[] = [];
  const consoleErrorSpy = jest
    .spyOn(console, 'error')
    .mockImplementation((...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(' '));
    });
  const logEventSpy = jest
    .spyOn(analytics, 'logEvent')
    .mockImplementation(() => {});

  const storyMap = new Map(catalog.map((spec) => [spec.id, toStoryWithId(spec)]));
  const initialSpec = catalog.find((spec) => spec.id === history.initialStoryId);
  if (!initialSpec) {
    throw new Error(`Unknown initial story id: ${history.initialStoryId}`);
  }
  const initialStory = storyMap.get(initialSpec.id)!;

  const stateCell = createCell<HarnessState>({
    isPlaying: false,
    elapsedTime: initialElapsedTime,
    totalElapsedTime: initialElapsedTime,
    durations: initialStory.durations,
    currentStoryId: initialStory.id,
  });
  const mountedCell = createCell<boolean>(true);
  const currentStoryCell = createCell(initialStory);
  const staleCallbacksFiredCell = createCell(0);

  const handleStateChange = (next: HarnessState) => {
    stateCell.set(next);
  };

  const rendered = render(
    <ModelPlaybackHarness
      story={initialStory}
      onStateChange={handleStateChange}
    />,
  );

  const readActualSnapshot = (): ObservablePlaybackSnapshot => {
    const lifted = liftedStore.getState();
    const selectedActionId =
      lifted.stagedActionIds[lifted.currentStateIndex] !== undefined
        ? lifted.stagedActionIds[lifted.currentStateIndex]
        : -1;
    const countEvents = (eventType: string): number =>
      logEventSpy.mock.calls.filter(
        ([event]) => event && event.type === eventType,
      ).length;
    const completionCount = countEvents('completeStory');
    const playCount = countEvents('play');
    const stopCount = countEvents('stop');
    const harnessState = stateCell.get();
    const isMounted = mountedCell.get();
    const playButton = isMounted
      ? rendered.queryByLabelText('Play story')
      : null;
    const stopButton = isMounted
      ? rendered.queryByLabelText('Stop story')
      : null;

    return {
      mounted: isMounted,
      storyId: currentStoryCell.get().id,
      selectedActionId,
      isPlaying: isMounted ? harnessState.isPlaying : false,
      elapsedTime: harnessState.elapsedTime,
      completionCount,
      playCount,
      stopCount,
      canPlay:
        isMounted &&
        playButton !== null &&
        playButton.getAttribute('aria-disabled') !== 'true',
      canStop:
        isMounted &&
        stopButton !== null &&
        stopButton.getAttribute('aria-disabled') !== 'true',
    };
  };

  const applyCommand = (command: PlaybackCommand): void => {
    switch (command.type) {
      case 'play': {
        if (!mountedCell.get()) {
          return;
        }
        const playButton = rendered.queryByLabelText('Play story');
        if (
          playButton &&
          (options.bypassAriaDisabledOnPlay ||
            playButton.getAttribute('aria-disabled') !== 'true')
        ) {
          fireEvent.click(playButton);
        }
        return;
      }
      case 'resume': {
        if (!mountedCell.get() || stateCell.get().elapsedTime < 0) {
          return;
        }
        const playButton = rendered.queryByLabelText('Play story');
        if (
          playButton &&
          playButton.getAttribute('aria-disabled') !== 'true'
        ) {
          fireEvent.click(playButton);
        }
        return;
      }
      case 'pause': {
        if (!mountedCell.get()) {
          return;
        }
        const pauseButton = rendered.queryByLabelText('Pause story');
        if (pauseButton) {
          fireEvent.click(pauseButton);
        }
        return;
      }
      case 'stop': {
        if (!mountedCell.get()) {
          return;
        }
        const stopButton = rendered.queryByLabelText('Stop story');
        if (
          stopButton &&
          (options.bypassAriaDisabledOnStop ||
            stopButton.getAttribute('aria-disabled') !== 'true')
        ) {
          fireEvent.click(stopButton);
        }
        return;
      }
      case 'seek': {
        if (!mountedCell.get()) {
          return;
        }
        const cards = rendered.container.querySelectorAll('.action-card');
        const targetCard = cards[command.actionId - 1];
        if (targetCard) {
          fireEvent.click(targetCard);
        }
        return;
      }
      case 'skip': {
        if (!mountedCell.get()) {
          return;
        }
        const cards = rendered.container.querySelectorAll('.action-card');
        const targetCard = cards[command.actionId - 1];
        const toggleButton = targetCard
          ? targetCard.querySelector('[title="Toggle visibility"]')
          : null;
        if (toggleButton) {
          fireEvent.click(toggleButton);
        }
        return;
      }
      case 'switchStory': {
        if (!mountedCell.get()) {
          return;
        }
        const nextStory = storyMap.get(command.storyId);
        if (!nextStory || nextStory.id === currentStoryCell.get().id) {
          return;
        }
        currentStoryCell.set(nextStory);
        rendered.rerender(
          <ModelPlaybackHarness
            story={nextStory}
            onStateChange={handleStateChange}
          />,
        );
        return;
      }
      case 'unmount': {
        if (!mountedCell.get()) {
          return;
        }
        rendered.unmount();
        mountedCell.set(false);
        return;
      }
      case 'advance': {
        clock.advance(command.ms);
        return;
      }
      case 'fireStaleCallbacks': {
        const count = clock.fireCancelledCallbacks();
        staleCallbacksFiredCell.set(staleCallbacksFiredCell.get() + count);
        break;
      }
      default:
        break;
    }
  };

  try {
    const initialModel = createInitialModelState(initialSpec, startNow);
    const initialExpected = toObservableSnapshot(initialModel);
    const initialActual = readActualSnapshot();

    if (
      !snapshotsMatch(initialExpected, initialActual) ||
      consoleErrors.length > 0
    ) {
      return {
        passed: false,
        mismatch: {
          stepIndex: -1,
          command: { type: 'advance', ms: 0 },
          expected: initialExpected,
          actual: initialActual,
          consoleErrors: consoleErrors.slice(),
          reason: describeMismatch(
            initialExpected,
            initialActual,
            consoleErrors,
          ),
        },
        stepsExecuted: 0,
        staleCallbacksFired: 0,
        finalModel: initialModel,
        finalActual: initialActual,
      };
    }

    const executeStep = (
      stepIndex: number,
      model: PlaybackModelState,
    ): HistoryExecutionResult => {
      if (stepIndex >= history.commands.length) {
        return {
          passed: true,
          mismatch: null,
          stepsExecuted: history.commands.length,
          staleCallbacksFired: staleCallbacksFiredCell.get(),
          finalModel: model,
          finalActual: readActualSnapshot(),
        };
      }

      const command = history.commands[stepIndex];
      applyCommand(command);
      const nextModel = stepPlaybackModel(model, command, catalog);
      const expected = toObservableSnapshot(nextModel);
      const actual = readActualSnapshot();

      if (!snapshotsMatch(expected, actual) || consoleErrors.length > 0) {
        return {
          passed: false,
          mismatch: {
            stepIndex,
            command,
            expected,
            actual,
            consoleErrors: consoleErrors.slice(),
            reason: describeMismatch(expected, actual, consoleErrors),
          },
          stepsExecuted: stepIndex + 1,
          staleCallbacksFired: staleCallbacksFiredCell.get(),
          finalModel: nextModel,
          finalActual: actual,
        };
      }

      return executeStep(stepIndex + 1, nextModel);
    };

    return executeStep(0, initialModel);
  } finally {
    if (mountedCell.get()) {
      act(() => {
        rendered.unmount();
      });
      mountedCell.set(false);
    }
    if (rendered.container.parentNode) {
      rendered.container.parentNode.removeChild(rendered.container);
    }
    clock.restore();
    jest.clearAllTimers();
    liftedStore.dispatch(ActionCreators.reset());
    jest.useRealTimers();
    consoleErrorSpy.mockRestore();
    logEventSpy.mockRestore();
    // eslint-disable-next-line immutable/no-mutation
    Element.prototype.scrollBy = originalScrollBy;
  }
};

export interface MinimizedCounterexample {
  readonly seed: number;
  readonly initialStoryId: string;
  readonly originalLength: number;
  readonly minimizedCommands: readonly PlaybackCommand[];
  readonly failure: StepMismatch;
}

export const reproduceAndMinimize = (
  history: GeneratedHistory,
  catalog: readonly StorySpec[] = STORY_CATALOG,
): MinimizedCounterexample | null => {
  const initialRun = runHistoryAgainstAdapter(history, catalog);
  if (initialRun.passed || !initialRun.mismatch) {
    return null;
  }

  const minimized = minimizeFailingCommands(
    history.commands,
    (candidate) =>
      !runHistoryAgainstAdapter(
        {
          seed: history.seed,
          initialStoryId: history.initialStoryId,
          commands: candidate,
        },
        catalog,
      ).passed,
  );

  const replay = runHistoryAgainstAdapter(
    {
      seed: history.seed,
      initialStoryId: history.initialStoryId,
      commands: minimized,
    },
    catalog,
  );

  if (replay.passed || !replay.mismatch) {
    return {
      seed: history.seed,
      initialStoryId: history.initialStoryId,
      originalLength: history.commands.length,
      minimizedCommands: history.commands,
      failure: initialRun.mismatch,
    };
  }

  return {
    seed: history.seed,
    initialStoryId: history.initialStoryId,
    originalLength: history.commands.length,
    minimizedCommands: minimized,
    failure: replay.mismatch,
  };
};

export const formatCounterexample = (ce: MinimizedCounterexample): string =>
  [
    `Counterexample (seed=${ce.seed}, initialStory=${ce.initialStoryId}, minimized ${ce.originalLength} -> ${ce.minimizedCommands.length} steps):`,
    ...ce.minimizedCommands.map(
      (cmd, idx) => `  ${idx + 1}. ${formatCommand(cmd)}`,
    ),
    `Failed at step ${ce.failure.stepIndex + 1} (${formatCommand(
      ce.failure.command,
    )}): ${ce.failure.reason}`,
  ].join('\n');
