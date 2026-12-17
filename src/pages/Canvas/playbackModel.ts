export interface StorySpec {
  readonly id: string;
  readonly durations: readonly number[];
}

export const STORY_CATALOG: readonly StorySpec[] = [
  { id: 's1', durations: [1000, 2000, 0] },
  { id: 's2', durations: [500, 0, 1500, 0] },
  { id: 's3', durations: [1000, 2000, 5000] },
  { id: 's4', durations: [1200] },
  { id: 's5', durations: [0, 0, 0] },
  { id: 's0', durations: [] },
];

export type PlaybackCommand =
  | { readonly type: 'play' }
  | { readonly type: 'pause' }
  | { readonly type: 'resume' }
  | { readonly type: 'stop' }
  | { readonly type: 'seek'; readonly actionId: number }
  | { readonly type: 'skip'; readonly actionId: number }
  | { readonly type: 'switchStory'; readonly storyId: string }
  | { readonly type: 'unmount' }
  | { readonly type: 'advance'; readonly ms: number }
  | { readonly type: 'fireStaleCallbacks' };

export interface PendingTimerSpec {
  readonly startedAt: number;
  readonly fireAt: number;
  readonly targetActionId: number;
  readonly carriedElapsed: number;
}

export interface PlaybackModelState {
  readonly mounted: boolean;
  readonly now: number;
  readonly storyId: string;
  readonly durations: readonly number[];
  readonly actionCount: number;
  readonly skippedIds: readonly number[];
  readonly selectedActionId: number;
  readonly isPlaying: boolean;
  readonly elapsedTime: number;
  readonly completionCount: number;
  readonly playCount: number;
  readonly stopCount: number;
  readonly pendingTimer: PendingTimerSpec | null;
  readonly cancelledDeadlines: readonly number[];
}

export interface ObservablePlaybackSnapshot {
  readonly mounted: boolean;
  readonly storyId: string;
  readonly selectedActionId: number;
  readonly isPlaying: boolean;
  readonly elapsedTime: number;
  readonly completionCount: number;
  readonly playCount: number;
  readonly stopCount: number;
  readonly canPlay: boolean;
  readonly canStop: boolean;
}

export const MODEL_STOPPED_ELAPSED = -1;
const MAX_ZERO_MS_HOPS = 32;

const findStory = (
  catalog: readonly StorySpec[],
  storyId: string,
): StorySpec => {
  const found = catalog.find((story) => story.id === storyId);
  if (!found) {
    throw new Error(`Unknown story id: ${storyId}`);
  }
  return found;
};

const isActionActive = (
  skippedIds: readonly number[],
  actionId: number,
  actionCount: number,
): boolean =>
  actionId >= 0 &&
  actionId <= actionCount &&
  (actionId === 0 || !skippedIds.includes(actionId));

const findNextActiveAfter = (
  skippedIds: readonly number[],
  currentActionId: number,
  actionCount: number,
): number | undefined => {
  const start = Math.max(1, currentActionId + 1);
  const candidates = Array.from(
    { length: Math.max(0, actionCount - start + 1) },
    (_, offset) => start + offset,
  );
  return candidates.find((id) => !skippedIds.includes(id));
};

const stepDurationFor = (
  durations: readonly number[],
  actionId: number,
): number | undefined => {
  if (actionId === 0) {
    return 0;
  }
  const index = actionId - 1;
  if (index < 0 || index >= durations.length) {
    return undefined;
  }
  const raw = durations[index];
  if (!Number.isFinite(raw)) {
    return undefined;
  }
  return Math.max(0, raw);
};

const recordCancelledDeadline = (
  deadlines: readonly number[],
  timer: PendingTimerSpec | null,
): readonly number[] => (timer ? deadlines.concat(timer.fireAt) : deadlines);

const toggleInSortedList = (
  list: readonly number[],
  id: number,
): readonly number[] =>
  list.includes(id)
    ? list.filter((item) => item !== id)
    : list.concat(id).sort((a, b) => a - b);

export const createInitialModelState = (
  story: StorySpec,
  startNow = 10000,
): PlaybackModelState => ({
  mounted: true,
  now: startNow,
  storyId: story.id,
  durations: story.durations.slice(),
  actionCount: story.durations.length,
  skippedIds: [],
  selectedActionId: story.durations.length,
  isPlaying: false,
  elapsedTime: MODEL_STOPPED_ELAPSED,
  completionCount: 0,
  playCount: 0,
  stopCount: 0,
  pendingTimer: null,
  cancelledDeadlines: [],
});

export const toObservableSnapshot = (
  state: PlaybackModelState,
): ObservablePlaybackSnapshot => {
  const currentActive = isActionActive(
    state.skippedIds,
    state.selectedActionId,
    state.actionCount,
  );
  const nextActive = findNextActiveAfter(
    state.skippedIds,
    state.selectedActionId,
    state.actionCount,
  );
  const duration = stepDurationFor(state.durations, state.selectedActionId);

  return {
    mounted: state.mounted,
    storyId: state.storyId,
    selectedActionId: state.selectedActionId,
    isPlaying: state.isPlaying,
    elapsedTime: state.elapsedTime,
    completionCount: state.completionCount,
    playCount: state.playCount,
    stopCount: state.stopCount,
    canPlay:
      state.mounted &&
      !state.isPlaying &&
      currentActive &&
      nextActive !== undefined &&
      duration !== undefined,
    canStop: state.mounted && (state.isPlaying || state.elapsedTime >= 0),
  };
};

const startPlayingFromCurrent = (
  state: PlaybackModelState,
): PlaybackModelState => {
  if (!state.mounted || state.isPlaying) {
    return state;
  }

  const currentActive = isActionActive(
    state.skippedIds,
    state.selectedActionId,
    state.actionCount,
  );
  const nextActive = findNextActiveAfter(
    state.skippedIds,
    state.selectedActionId,
    state.actionCount,
  );
  const duration = stepDurationFor(state.durations, state.selectedActionId);

  if (!currentActive || nextActive === undefined || duration === undefined) {
    return state;
  }

  const carriedElapsed = state.elapsedTime >= 0 ? state.elapsedTime : 0;
  const remainingDelay = Math.max(0, duration - carriedElapsed);

  return {
    ...state,
    isPlaying: true,
    playCount: state.playCount + 1,
    pendingTimer: {
      startedAt: state.now,
      fireAt: state.now + remainingDelay,
      targetActionId: nextActive,
      carriedElapsed,
    },
  };
};

const advancePlaybackLoop = (
  state: PlaybackModelState,
  endTime: number,
  hopsRemaining: number,
): PlaybackModelState => {
  if (
    !state.mounted ||
    !state.isPlaying ||
    !state.pendingTimer ||
    state.pendingTimer.fireAt > endTime ||
    hopsRemaining <= 0
  ) {
    return {
      ...state,
      now: endTime,
    };
  }

  const fireTime = state.pendingTimer.fireAt;
  const arrivedActionId = state.pendingTimer.targetActionId;
  const nextActive = findNextActiveAfter(
    state.skippedIds,
    arrivedActionId,
    state.actionCount,
  );

  if (nextActive === undefined) {
    return {
      ...state,
      now: endTime,
      selectedActionId: arrivedActionId,
      isPlaying: false,
      elapsedTime: MODEL_STOPPED_ELAPSED,
      completionCount: state.completionCount + 1,
      pendingTimer: null,
    };
  }

  const nextDuration = stepDurationFor(state.durations, arrivedActionId);
  if (nextDuration === undefined) {
    return {
      ...state,
      now: endTime,
      selectedActionId: arrivedActionId,
      isPlaying: false,
      elapsedTime: MODEL_STOPPED_ELAPSED,
      pendingTimer: null,
    };
  }

  return advancePlaybackLoop(
    {
      ...state,
      now: fireTime,
      selectedActionId: arrivedActionId,
      elapsedTime: MODEL_STOPPED_ELAPSED,
      pendingTimer: {
        startedAt: fireTime,
        fireAt: fireTime + nextDuration,
        targetActionId: nextActive,
        carriedElapsed: 0,
      },
    },
    endTime,
    hopsRemaining - 1,
  );
};

export const stepPlaybackModel = (
  state: PlaybackModelState,
  command: PlaybackCommand,
  catalog: readonly StorySpec[] = STORY_CATALOG,
): PlaybackModelState => {
  switch (command.type) {
    case 'play':
      return startPlayingFromCurrent(state);

    case 'resume':
      if (state.elapsedTime < 0) {
        return state;
      }
      return startPlayingFromCurrent(state);

    case 'pause': {
      if (!state.mounted || !state.isPlaying) {
        return state;
      }
      const fallbackElapsed = state.elapsedTime >= 0 ? state.elapsedTime : 0;
      const baseElapsed = state.pendingTimer
        ? state.pendingTimer.carriedElapsed
        : fallbackElapsed;
      const runDelta = state.pendingTimer
        ? Math.max(0, state.now - state.pendingTimer.startedAt)
        : 0;
      const duration = stepDurationFor(state.durations, state.selectedActionId);
      const rawElapsed = baseElapsed + runDelta;
      const clampedElapsed =
        duration !== undefined ? Math.min(duration, rawElapsed) : rawElapsed;

      return {
        ...state,
        isPlaying: false,
        elapsedTime: clampedElapsed,
        pendingTimer: null,
        cancelledDeadlines: recordCancelledDeadline(
          state.cancelledDeadlines,
          state.pendingTimer,
        ),
      };
    }

    case 'stop': {
      if (!state.mounted) {
        return state;
      }
      if (!state.isPlaying && state.elapsedTime < 0) {
        return state;
      }
      return {
        ...state,
        isPlaying: false,
        elapsedTime: MODEL_STOPPED_ELAPSED,
        stopCount: state.stopCount + 1,
        pendingTimer: null,
        cancelledDeadlines: recordCancelledDeadline(
          state.cancelledDeadlines,
          state.pendingTimer,
        ),
      };
    }

    case 'seek': {
      if (
        !state.mounted ||
        state.isPlaying ||
        command.actionId < 1 ||
        command.actionId > state.actionCount ||
        state.skippedIds.includes(command.actionId)
      ) {
        return state;
      }
      const changed = command.actionId !== state.selectedActionId;
      return {
        ...state,
        selectedActionId: command.actionId,
        elapsedTime: changed ? MODEL_STOPPED_ELAPSED : state.elapsedTime,
      };
    }

    case 'skip': {
      if (
        !state.mounted ||
        command.actionId < 1 ||
        command.actionId > state.actionCount
      ) {
        return state;
      }

      const wasActive = !state.skippedIds.includes(command.actionId);
      const nextSkippedIds = toggleInSortedList(
        state.skippedIds,
        command.actionId,
      );
      const hidesSelected =
        wasActive && command.actionId === state.selectedActionId;
      const nextSelectedActionId = hidesSelected
        ? command.actionId - 1
        : state.selectedActionId;
      const cursorMoved = nextSelectedActionId !== state.selectedActionId;

      if (!state.isPlaying) {
        return {
          ...state,
          skippedIds: nextSkippedIds,
          selectedActionId: nextSelectedActionId,
          elapsedTime: cursorMoved ? MODEL_STOPPED_ELAPSED : state.elapsedTime,
        };
      }

      const nextActive = findNextActiveAfter(
        nextSkippedIds,
        nextSelectedActionId,
        state.actionCount,
      );
      const currentStillActive = isActionActive(
        nextSkippedIds,
        nextSelectedActionId,
        state.actionCount,
      );

      if (!currentStillActive || nextActive === undefined) {
        return {
          ...state,
          skippedIds: nextSkippedIds,
          selectedActionId: nextSelectedActionId,
          isPlaying: false,
          elapsedTime: MODEL_STOPPED_ELAPSED,
          pendingTimer: null,
          cancelledDeadlines: recordCancelledDeadline(
            state.cancelledDeadlines,
            state.pendingTimer,
          ),
        };
      }

      const nextDuration = stepDurationFor(
        state.durations,
        nextSelectedActionId,
      );
      if (nextDuration === undefined) {
        return {
          ...state,
          skippedIds: nextSkippedIds,
          selectedActionId: nextSelectedActionId,
          isPlaying: false,
          elapsedTime: MODEL_STOPPED_ELAPSED,
          pendingTimer: null,
          cancelledDeadlines: recordCancelledDeadline(
            state.cancelledDeadlines,
            state.pendingTimer,
          ),
        };
      }

      const targetChanged =
        cursorMoved ||
        !state.pendingTimer ||
        state.pendingTimer.targetActionId !== nextActive;

      if (!targetChanged) {
        return {
          ...state,
          skippedIds: nextSkippedIds,
        };
      }

      const fallbackElapsed = state.elapsedTime >= 0 ? state.elapsedTime : 0;
      const priorElapsed = state.pendingTimer
        ? state.pendingTimer.carriedElapsed
        : fallbackElapsed;
      const activeDelta = state.pendingTimer
        ? Math.max(0, state.now - state.pendingTimer.startedAt)
        : 0;
      const elapsedBeforeReschedule = cursorMoved
        ? 0
        : priorElapsed + activeDelta;
      const remainingDelay = Math.max(
        0,
        nextDuration - elapsedBeforeReschedule,
      );

      return {
        ...state,
        skippedIds: nextSkippedIds,
        selectedActionId: nextSelectedActionId,
        elapsedTime: cursorMoved ? MODEL_STOPPED_ELAPSED : state.elapsedTime,
        pendingTimer: {
          startedAt: state.now,
          fireAt: state.now + remainingDelay,
          targetActionId: nextActive,
          carriedElapsed: Math.min(nextDuration, elapsedBeforeReschedule),
        },
        cancelledDeadlines: recordCancelledDeadline(
          state.cancelledDeadlines,
          state.pendingTimer,
        ),
      };
    }

    case 'switchStory': {
      if (!state.mounted || command.storyId === state.storyId) {
        return state;
      }
      const nextStory = findStory(catalog, command.storyId);
      return {
        ...state,
        storyId: nextStory.id,
        durations: nextStory.durations.slice(),
        actionCount: nextStory.durations.length,
        skippedIds: [],
        selectedActionId: nextStory.durations.length,
        isPlaying: false,
        elapsedTime: MODEL_STOPPED_ELAPSED,
        pendingTimer: null,
        cancelledDeadlines: recordCancelledDeadline(
          state.cancelledDeadlines,
          state.pendingTimer,
        ),
      };
    }

    case 'unmount': {
      if (!state.mounted) {
        return state;
      }
      return {
        ...state,
        mounted: false,
        isPlaying: false,
        pendingTimer: null,
        cancelledDeadlines: recordCancelledDeadline(
          state.cancelledDeadlines,
          state.pendingTimer,
        ),
      };
    }

    case 'advance': {
      const safeMs = Math.max(0, command.ms);
      return advancePlaybackLoop(state, state.now + safeMs, MAX_ZERO_MS_HOPS);
    }

    case 'fireStaleCallbacks':
      return state;

    default:
      return state;
  }
};

export interface RngState {
  readonly seed: number;
}

const PRNG_MODULUS = 2147483647;
const PRNG_MULTIPLIER = 48271;

export const createRng = (seed: number): RngState => {
  const normalized = Math.abs(Math.floor(seed)) % (PRNG_MODULUS - 1);
  return { seed: normalized === 0 ? 1 : normalized };
};

export const nextInt = (
  rng: RngState,
  minInclusive: number,
  maxInclusive: number,
): readonly [number, RngState] => {
  const nextSeed = (rng.seed * PRNG_MULTIPLIER) % PRNG_MODULUS;
  const span = maxInclusive - minInclusive + 1;
  const value = minInclusive + (nextSeed % span);
  return [value, { seed: nextSeed }];
};

const pickOne = <T>(
  rng: RngState,
  items: readonly T[],
): readonly [T, RngState] => {
  const [index, nextRng] = nextInt(rng, 0, items.length - 1);
  return [items[index], nextRng];
};

export interface GeneratedHistory {
  readonly seed: number;
  readonly initialStoryId: string;
  readonly commands: readonly PlaybackCommand[];
}

export interface GeneratorBounds {
  readonly minSteps: number;
  readonly maxSteps: number;
  readonly includeMidPlaySkip: boolean;
}

const DEFAULT_GENERATOR_BOUNDS: GeneratorBounds = {
  minSteps: 14,
  maxSteps: 28,
  includeMidPlaySkip: true,
};

const generateAdvanceDelta = (
  rng: RngState,
  state: PlaybackModelState,
): readonly [number, RngState] => {
  const [mode, rng1] = nextInt(rng, 0, 5);
  if (state.pendingTimer) {
    const remaining = Math.max(0, state.pendingTimer.fireAt - state.now);
    if (mode === 0) {
      return [0, rng1];
    }
    if (mode === 1 && remaining > 1) {
      return [Math.max(1, Math.floor(remaining / 2)), rng1];
    }
    if (mode === 2 && remaining > 0) {
      return [remaining - 1, rng1];
    }
    if (mode === 3) {
      return [remaining, rng1];
    }
    if (mode === 4) {
      return [remaining + 1, rng1];
    }
    return [remaining + 3000, rng1];
  }

  if (state.cancelledDeadlines.length > 0 && mode <= 3) {
    const maxCancelled = state.cancelledDeadlines.reduce(
      (maxVal, val) => (val > maxVal ? val : maxVal),
      state.now,
    );
    const pastAll = Math.max(500, maxCancelled - state.now + 500);
    return [pastAll, rng1];
  }

  return pickOne(rng1, [0, 1, 250, 1000, 3000, 6000]);
};

const generateNextCommand = (
  rng: RngState,
  state: PlaybackModelState,
  catalog: readonly StorySpec[],
  stepsRemaining: number,
  bounds: GeneratorBounds,
): readonly [PlaybackCommand, RngState] => {
  if (!state.mounted) {
    const [choice, rng1] = nextInt(rng, 0, 2);
    if (choice === 0) {
      return [{ type: 'fireStaleCallbacks' }, rng1];
    }
    const [ms, rng2] = generateAdvanceDelta(rng1, state);
    return [{ type: 'advance', ms }, rng2];
  }

  if (stepsRemaining <= 2 && state.cancelledDeadlines.length > 0) {
    if (stepsRemaining === 2) {
      const [ms, rng1] = generateAdvanceDelta(rng, state);
      return [{ type: 'advance', ms }, rng1];
    }
    return [{ type: 'fireStaleCallbacks' }, rng];
  }

  const [roll, rng1] = nextInt(rng, 0, 99);

  if (state.isPlaying) {
    if (roll < 28) {
      const [ms, rng2] = generateAdvanceDelta(rng1, state);
      return [{ type: 'advance', ms }, rng2];
    }
    if (roll < 44) {
      return [{ type: 'pause' }, rng1];
    }
    if (roll < 56) {
      return [{ type: 'stop' }, rng1];
    }
    if (roll < 72) {
      const others = catalog.filter((story) => story.id !== state.storyId);
      const [story, rng2] = pickOne(rng1, others);
      return [{ type: 'switchStory', storyId: story.id }, rng2];
    }
    if (roll < 80 && bounds.includeMidPlaySkip && state.actionCount > 0) {
      const [actionId, rng2] = nextInt(rng1, 1, state.actionCount);
      return [{ type: 'skip', actionId }, rng2];
    }
    if (roll < 88) {
      return [{ type: 'unmount' }, rng1];
    }
    if (roll < 94 && state.actionCount > 0) {
      const [actionId, rng2] = nextInt(rng1, 1, state.actionCount);
      return [{ type: 'seek', actionId }, rng2];
    }
    return [{ type: 'fireStaleCallbacks' }, rng1];
  }

  const isPaused = state.elapsedTime >= 0;
  if (isPaused && roll < 28) {
    return [{ type: 'resume' }, rng1];
  }
  if (roll < 24) {
    return [{ type: 'play' }, rng1];
  }
  if (roll < 46 && state.actionCount > 0) {
    const [actionId, rng2] = nextInt(rng1, 1, state.actionCount);
    return [{ type: 'seek', actionId }, rng2];
  }
  if (roll < 62 && state.actionCount > 0) {
    const [actionId, rng2] = nextInt(rng1, 1, state.actionCount);
    return [{ type: 'skip', actionId }, rng2];
  }
  if (roll < 74) {
    const [ms, rng2] = generateAdvanceDelta(rng1, state);
    return [{ type: 'advance', ms }, rng2];
  }
  if (roll < 84) {
    return [{ type: 'stop' }, rng1];
  }
  if (roll < 92) {
    const others = catalog.filter((story) => story.id !== state.storyId);
    const [story, rng2] = pickOne(rng1, others);
    return [{ type: 'switchStory', storyId: story.id }, rng2];
  }
  if (roll < 96) {
    return [{ type: 'fireStaleCallbacks' }, rng1];
  }
  return [{ type: 'unmount' }, rng1];
};

const generateCommandsRecursive = (
  rng: RngState,
  state: PlaybackModelState,
  catalog: readonly StorySpec[],
  stepsRemaining: number,
  bounds: GeneratorBounds,
  acc: readonly PlaybackCommand[],
): readonly PlaybackCommand[] => {
  if (stepsRemaining <= 0) {
    return acc;
  }
  const [command, nextRng] = generateNextCommand(
    rng,
    state,
    catalog,
    stepsRemaining,
    bounds,
  );
  const nextState = stepPlaybackModel(state, command, catalog);
  return generateCommandsRecursive(
    nextRng,
    nextState,
    catalog,
    stepsRemaining - 1,
    bounds,
    acc.concat(command),
  );
};

export const generateHistory = (
  seed: number,
  catalog: readonly StorySpec[] = STORY_CATALOG,
  bounds: GeneratorBounds = DEFAULT_GENERATOR_BOUNDS,
): GeneratedHistory => {
  const rng0 = createRng(seed);
  const [initialStory, rng1] = pickOne(rng0, catalog);
  const [stepCount, rng2] = nextInt(rng1, bounds.minSteps, bounds.maxSteps);
  const initialState = createInitialModelState(initialStory);
  const commands = generateCommandsRecursive(
    rng2,
    initialState,
    catalog,
    stepCount,
    bounds,
    [],
  );

  return {
    seed,
    initialStoryId: initialStory.id,
    commands,
  };
};

export const minimizeFailingCommands = (
  commands: readonly PlaybackCommand[],
  failsPredicate: (candidate: readonly PlaybackCommand[]) => boolean,
): readonly PlaybackCommand[] => {
  const tryRemoveChunks = (
    current: readonly PlaybackCommand[],
    chunkSize: number,
  ): readonly PlaybackCommand[] => {
    if (chunkSize < 1 || current.length <= 1) {
      return current;
    }

    const stepFrom = (
      seq: readonly PlaybackCommand[],
      index: number,
    ): readonly PlaybackCommand[] => {
      if (index >= seq.length) {
        return seq;
      }
      const candidate = seq
        .slice(0, index)
        .concat(seq.slice(index + chunkSize));
      if (candidate.length > 0 && failsPredicate(candidate)) {
        return stepFrom(candidate, index);
      }
      return stepFrom(seq, index + 1);
    };

    const reduced = stepFrom(current, 0);
    if (reduced.length < current.length) {
      return tryRemoveChunks(reduced, Math.min(chunkSize, reduced.length - 1));
    }
    return tryRemoveChunks(reduced, Math.floor(chunkSize / 2));
  };

  return tryRemoveChunks(commands, Math.max(1, Math.floor(commands.length / 2)));
};

export const formatCommand = (command: PlaybackCommand): string => {
  switch (command.type) {
    case 'seek':
      return `seek(${command.actionId})`;
    case 'skip':
      return `skip(${command.actionId})`;
    case 'switchStory':
      return `switchStory(${command.storyId})`;
    case 'advance':
      return `advance(${command.ms}ms)`;
    default:
      return command.type;
  }
};

export interface TraceCoverage {
  readonly histories: number;
  readonly totalSteps: number;
  readonly commandCounts: Readonly<Record<PlaybackCommand['type'], number>>;
  readonly completedRuns: number;
  readonly cancelledTimers: number;
  readonly advancesPastCancelledDeadlines: number;
  readonly visitedAbstractStates: readonly string[];
}

export const summarizeModelCoverage = (
  histories: readonly GeneratedHistory[],
  catalog: readonly StorySpec[] = STORY_CATALOG,
): TraceCoverage => {
  const emptyCounts: Record<PlaybackCommand['type'], number> = {
    play: 0,
    pause: 0,
    resume: 0,
    stop: 0,
    seek: 0,
    skip: 0,
    switchStory: 0,
    unmount: 0,
    advance: 0,
    fireStaleCallbacks: 0,
  };

  const abstractStateKey = (state: PlaybackModelState): string => {
    const getElapsedBucket = (): string => {
      if (state.elapsedTime < 0) {
        return 'stopped';
      }
      return state.elapsedTime === 0 ? 'paused0' : 'pausedPos';
    };

    const getCursorBucket = (): string => {
      if (state.selectedActionId === 0) {
        return 'init';
      }
      if (state.skippedIds.includes(state.selectedActionId)) {
        return 'skipped';
      }
      const nextActive = findNextActiveAfter(
        state.skippedIds,
        state.selectedActionId,
        state.actionCount,
      );
      return nextActive === undefined ? 'terminal' : 'middle';
    };

    return `${state.mounted ? 'm' : 'u'}:${
      state.isPlaying ? 'play' : 'idle'
    }:${getElapsedBucket()}:${getCursorBucket()}`;
  };

  const initialAcc = {
    totalSteps: 0,
    commandCounts: emptyCounts,
    completedRuns: 0,
    cancelledTimers: 0,
    advancesPastCancelledDeadlines: 0,
    stateKeys: [] as readonly string[],
  };

  const finalAcc = histories.reduce((acc, history) => {
    const initialStory = findStory(catalog, history.initialStoryId);
    const startState = createInitialModelState(initialStory);
    const startKey = abstractStateKey(startState);

    const afterHistory = history.commands.reduce(
      (inner, command) => {
        const nextState = stepPlaybackModel(inner.state, command, catalog);
        const key = abstractStateKey(nextState);
        const addedCancelled =
          nextState.cancelledDeadlines.length -
          inner.state.cancelledDeadlines.length;
        const pastCancelled =
          command.type === 'advance' &&
          inner.state.cancelledDeadlines.some(
            (deadline) =>
              inner.state.now <= deadline && nextState.now > deadline,
          )
            ? 1
            : 0;
        const nextCounts = {
          ...inner.commandCounts,
          [command.type]: inner.commandCounts[command.type] + 1,
        };
        const nextStateKeys = inner.stateKeys.includes(key)
          ? inner.stateKeys
          : inner.stateKeys.concat(key);

        return {
          state: nextState,
          totalSteps: inner.totalSteps + 1,
          commandCounts: nextCounts,
          cancelledTimers: inner.cancelledTimers + Math.max(0, addedCancelled),
          advancesPastCancelledDeadlines:
            inner.advancesPastCancelledDeadlines + pastCancelled,
          stateKeys: nextStateKeys,
        };
      },
      {
        state: startState,
        totalSteps: acc.totalSteps,
        commandCounts: acc.commandCounts,
        cancelledTimers: acc.cancelledTimers,
        advancesPastCancelledDeadlines: acc.advancesPastCancelledDeadlines,
        stateKeys: acc.stateKeys.includes(startKey)
          ? acc.stateKeys
          : acc.stateKeys.concat(startKey),
      },
    );

    return {
      totalSteps: afterHistory.totalSteps,
      commandCounts: afterHistory.commandCounts,
      completedRuns: acc.completedRuns + afterHistory.state.completionCount,
      cancelledTimers: afterHistory.cancelledTimers,
      advancesPastCancelledDeadlines:
        afterHistory.advancesPastCancelledDeadlines,
      stateKeys: afterHistory.stateKeys,
    };
  }, initialAcc);

  return {
    histories: histories.length,
    totalSteps: finalAcc.totalSteps,
    commandCounts: finalAcc.commandCounts,
    completedRuns: finalAcc.completedRuns,
    cancelledTimers: finalAcc.cancelledTimers,
    advancesPastCancelledDeadlines: finalAcc.advancesPastCancelledDeadlines,
    visitedAbstractStates: finalAcc.stateKeys,
  };
};

export const formatHistory = (history: GeneratedHistory): string =>
  `seed=${history.seed} initialStory=${history.initialStoryId} [${history.commands
    .map(formatCommand)
    .join(' -> ')}]`;
