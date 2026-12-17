import React from 'react';
import {
  isPlaybackStopped,
  planPlaybackStep,
  selectPlaybackCursor,
  STOPPED_ELAPSED_MS,
} from './playback';

/**
 * Audio follows the story monitor.
 * Stop (not playing, elapsed < 0, position < 0) pauses and rewinds to 0.
 * A position >= 0 seeks there and plays only while the monitor is playing.
 * Replacing the source pauses the outgoing element. The new one waits for
 * loadedmetadata, then starts at that offset. No source stops the outgoing audio.
 */
export const AUDIO_HAVE_METADATA = 1;
const MAX_ZERO_MS_HOPS = 32;

export interface AudioTransportInput {
  readonly isPlaying: boolean;
  readonly elapsedTime: number;
  readonly positionMs: number;
  readonly sourceId: string | null;
  readonly metadataLoaded: boolean;
}

export interface AudioTransportDecision {
  readonly stopSourceIds: readonly string[];
  readonly activeSourceId: string | null;
  readonly seekSec: number | null;
  readonly play: boolean;
  readonly pauseActive: boolean;
}

export interface AudioMemory {
  readonly input: AudioTransportInput | null;
  readonly pendingSeekSec: number | null;
}

export const initialAudioMemory: AudioMemory = {
  input: null,
  pendingSeekSec: null,
};

export interface AudioHandle {
  readonly id: string;
  currentTime: number;
  readonly paused: boolean;
  play: () => void | Promise<void>;
  pause: () => void;
}

export interface StoryAudioElement extends AudioHandle {
  readonly readyState: number;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface TimelinePositionInput {
  readonly stagedActionIds: readonly number[];
  readonly skippedActionIds: readonly number[];
  readonly durations: readonly number[];
  readonly currentStateIndex: number;
  readonly isPlaying: boolean;
}

export const sumPrecedingDurationMs = (
  durations: readonly number[],
  editableIndex: number,
): number => {
  if (!Number.isInteger(editableIndex) || editableIndex <= 0) {
    return 0;
  }

  return durations.slice(0, editableIndex).reduce((total, duration) => {
    if (!Number.isFinite(duration)) {
      return total;
    }

    return total + Math.max(0, duration);
  }, 0);
};

const isClearedPosition = (positionMs: number): boolean =>
  !Number.isFinite(positionMs) || positionMs < 0;

export const isStoppedAudio = (input: AudioTransportInput): boolean =>
  isPlaybackStopped(input.isPlaying, input.elapsedTime) &&
  isClearedPosition(input.positionMs);

export const positionToSeconds = (positionMs: number): number => {
  if (!Number.isFinite(positionMs) || positionMs <= 0) {
    return 0;
  }

  return positionMs / 1000;
};

const dwellPositionMs = (
  input: TimelinePositionInput,
  index: number,
  hops: number,
): number => {
  if (!input.isPlaying) {
    return sumPrecedingDurationMs(input.durations, index - 1);
  }

  const selection = selectPlaybackCursor({
    stagedActionIds: input.stagedActionIds,
    skippedActionIds: input.skippedActionIds,
    durations: input.durations,
    currentStateIndex: index,
  });
  const plan = planPlaybackStep({
    isPlaying: true,
    selection,
    elapsedTime: STOPPED_ELAPSED_MS,
    isResetting: false,
    hasAdvanced: hops > 0,
  });

  if (
    plan.type === 'schedule' &&
    plan.delayMs === 0 &&
    hops < MAX_ZERO_MS_HOPS
  ) {
    const nextIndex = input.stagedActionIds.indexOf(plan.nextActiveActionId);
    if (nextIndex >= 0) {
      return dwellPositionMs(input, nextIndex, hops + 1);
    }
  }

  if (plan.type === 'schedule') {
    return sumPrecedingDurationMs(input.durations, index - 1);
  }

  return STOPPED_ELAPSED_MS;
};

export const audioPositionMsForCursor = (
  input: TimelinePositionInput,
): number => dwellPositionMs(input, input.currentStateIndex, 0);

interface SeekResolution {
  readonly previous: AudioTransportInput | null;
  readonly next: AudioTransportInput;
  readonly pendingSeekSec: number | null;
  readonly outgoingCurrentTimeSec: number | null;
}

export const resolveSeekSec = ({
  previous,
  next,
  pendingSeekSec,
  outgoingCurrentTimeSec,
}: SeekResolution): number | null => {
  const stopped = isStoppedAudio(next);
  const wasStopped = previous !== null && isStoppedAudio(previous);
  const sourceChanged =
    previous !== null && previous.sourceId !== next.sourceId;
  const positionChanged =
    previous === null || previous.positionMs !== next.positionMs;
  const metadataBecameReady =
    previous !== null &&
    previous.sourceId === next.sourceId &&
    !previous.metadataLoaded &&
    next.metadataLoaded;

  if (stopped && (!wasStopped || sourceChanged)) {
    return 0;
  }

  if (!stopped && positionChanged && next.positionMs >= 0) {
    return positionToSeconds(next.positionMs);
  }

  if (!stopped && sourceChanged) {
    if (!positionChanged && outgoingCurrentTimeSec !== null) {
      return Math.max(0, outgoingCurrentTimeSec);
    }

    return positionToSeconds(next.positionMs);
  }

  if (metadataBecameReady && pendingSeekSec !== null) {
    return pendingSeekSec;
  }

  return null;
};

const emptyDecision = (
  stopSourceIds: readonly string[],
): AudioTransportDecision => ({
  stopSourceIds,
  activeSourceId: null,
  seekSec: null,
  play: false,
  pauseActive: false,
});

export const decideAudioTransport = (
  memory: AudioMemory,
  next: AudioTransportInput,
  outgoingCurrentTimeSec: number | null,
): { readonly memory: AudioMemory; readonly decision: AudioTransportDecision } => {
  const previous = memory.input;
  const stopSourceIds =
    previous !== null &&
    previous.sourceId !== null &&
    previous.sourceId !== next.sourceId
      ? [previous.sourceId]
      : [];

  if (next.sourceId === null) {
    return {
      memory: { input: next, pendingSeekSec: null },
      decision: emptyDecision(stopSourceIds),
    };
  }

  const seekSec = resolveSeekSec({
    previous,
    next,
    pendingSeekSec: memory.pendingSeekSec,
    outgoingCurrentTimeSec,
  });
  const deferUntilMetadata = seekSec !== null && !next.metadataLoaded;
  const transportChanged =
    previous === null ||
    previous.isPlaying !== next.isPlaying ||
    previous.sourceId !== next.sourceId ||
    seekSec !== null;
  const play =
    !deferUntilMetadata &&
    transportChanged &&
    next.isPlaying &&
    !isStoppedAudio(next);

  return {
    memory: {
      input: next,
      pendingSeekSec: deferUntilMetadata ? seekSec : null,
    },
    decision: {
      stopSourceIds,
      activeSourceId: next.sourceId,
      seekSec: deferUntilMetadata ? null : seekSec,
      play,
      pauseActive: deferUntilMetadata || (transportChanged && !play),
    },
  };
};

const assignCurrentTime = (handle: AudioHandle, seconds: number): void => {
  handle.currentTime = seconds; // eslint-disable-line
};

const invokePlay = (handle: AudioHandle): void => {
  try {
    const result = handle.play();
    if (result && typeof result.then === 'function') {
      result.then(
        () => undefined,
        () => undefined,
      );
    }
  } catch {
    // Autoplay rejection leaves the element paused. The monitor state stays.
  }
};

export const stopAudioHandle = (handle: AudioHandle): void => {
  handle.pause();
  assignCurrentTime(handle, 0);
};

export const applyAudioDecision = (
  handles: Readonly<Record<string, AudioHandle>>,
  decision: AudioTransportDecision,
): void => {
  decision.stopSourceIds.forEach((id) => {
    const outgoing = handles[id];
    if (outgoing) {
      stopAudioHandle(outgoing);
    }
  });

  if (!decision.activeSourceId) {
    return;
  }

  const active = handles[decision.activeSourceId];
  if (!active) {
    return;
  }

  if (decision.pauseActive && !decision.play) {
    active.pause();
  }

  if (decision.seekSec !== null) {
    assignCurrentTime(active, decision.seekSec);
  }

  if (decision.play) {
    invokePlay(active);
  }
};

export const syncAudioHandles = <T extends AudioHandle>(
  memory: AudioMemory,
  handles: Readonly<Record<string, T>>,
  next: AudioTransportInput,
): AudioMemory => {
  const previousId = memory.input ? memory.input.sourceId : null;
  const outgoing =
    previousId !== null && previousId !== next.sourceId
      ? handles[previousId]
      : undefined;
  const decided = decideAudioTransport(
    memory,
    next,
    outgoing ? outgoing.currentTime : null,
  );
  applyAudioDecision(handles, decided.decision);
  return decided.memory;
};

export const stopActiveAudio = <T extends AudioHandle>(
  memory: AudioMemory,
  handles: Readonly<Record<string, T>>,
): AudioMemory => {
  const sourceId = memory.input ? memory.input.sourceId : null;
  const active = sourceId ? handles[sourceId] : undefined;
  if (active) {
    stopAudioHandle(active);
  }

  return initialAudioMemory;
};

const setRef = <T>(ref: React.MutableRefObject<T>, value: T): void => {
  ref.current = value; // eslint-disable-line
};

export const useStoryAudio = ({
  element,
  isPlaying,
  elapsedTime,
  positionMs,
}: {
  element: StoryAudioElement | null;
  isPlaying: boolean;
  elapsedTime: number;
  positionMs: number;
}): void => {
  const memoryRef = React.useRef(initialAudioMemory);
  const handlesRef = React.useRef<Record<string, StoryAudioElement>>({});
  const identityRef = React.useRef<StoryAudioElement[]>([]);
  const elementRef = React.useRef<StoryAudioElement | null>(element);

  React.useEffect(() => {
    const sourceKeyFor = (audio: StoryAudioElement): string => {
      const existingIndex = identityRef.current.indexOf(audio);
      if (existingIndex >= 0) {
        return `${audio.id || 'story-audio'}:${existingIndex}`;
      }

      const nextIndex = identityRef.current.length;
      setRef(identityRef, identityRef.current.concat(audio));
      return `${audio.id || 'story-audio'}:${nextIndex}`;
    };

    setRef(elementRef, element);
    const sourceId = element ? sourceKeyFor(element) : null;
    if (element && sourceId) {
      setRef(handlesRef, { ...handlesRef.current, [sourceId]: element });
    }

    const metadataLoaded = element
      ? element.readyState >= AUDIO_HAVE_METADATA
      : false;
    setRef(
      memoryRef,
      syncAudioHandles(memoryRef.current, handlesRef.current, {
        isPlaying,
        elapsedTime,
        positionMs,
        sourceId,
        metadataLoaded,
      }),
    );

    if (!element || !sourceId) {
      return undefined;
    }

    const boundElement = element;
    const onMetadata = (): void => {
      if (elementRef.current !== boundElement) {
        return;
      }

      setRef(
        memoryRef,
        syncAudioHandles(memoryRef.current, handlesRef.current, {
          isPlaying,
          elapsedTime,
          positionMs,
          sourceId,
          metadataLoaded: boundElement.readyState >= AUDIO_HAVE_METADATA,
        }),
      );
    };

    boundElement.addEventListener('loadedmetadata', onMetadata);
    return () => {
      boundElement.removeEventListener('loadedmetadata', onMetadata);
    };
  }, [element, elapsedTime, isPlaying, positionMs]);

  React.useEffect(
    () => () => {
      setRef(
        memoryRef,
        stopActiveAudio(memoryRef.current, handlesRef.current),
      );
    },
    [],
  );
};
