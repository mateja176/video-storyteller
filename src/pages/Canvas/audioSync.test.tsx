/* eslint-disable immutable/no-mutation, immutable/no-let */

import { act, cleanup, render } from '@testing-library/react';
import React from 'react';
import {
  AudioHandle,
  AudioMemory,
  AudioTransportInput,
  audioPositionMsForCursor,
  initialAudioMemory,
  stopActiveAudio,
  sumPrecedingDurationMs,
  syncAudioHandles,
  useStoryAudio,
} from './audioSync';

interface MockAudio extends Omit<AudioHandle, 'paused'> {
  paused: boolean;
  readyState: number;
  playCount: number;
  pauseCount: number;
  metadataListeners: Array<() => void>;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

const createMock = (id: string, metadataLoaded = true): MockAudio => {
  const handle: MockAudio = {
    id,
    currentTime: 0,
    paused: true,
    readyState: metadataLoaded ? 1 : 0,
    playCount: 0,
    pauseCount: 0,
    metadataListeners: [],
    play: () => {
      handle.paused = false;
      handle.playCount += 1;
      return Promise.resolve();
    },
    pause: () => {
      handle.paused = true;
      handle.pauseCount += 1;
    },
    addEventListener: (type, listener) => {
      if (type === 'loadedmetadata') {
        handle.metadataListeners.push(listener);
      }
    },
    removeEventListener: (type, listener) => {
      if (type === 'loadedmetadata') {
        handle.metadataListeners = handle.metadataListeners.filter(
          (item) => item !== listener,
        );
      }
    },
  };
  return handle;
};

const input = (
  overrides: Partial<AudioTransportInput> &
    Pick<AudioTransportInput, 'sourceId'>,
): AudioTransportInput => ({
  isPlaying: false,
  elapsedTime: -1,
  positionMs: -1,
  metadataLoaded: true,
  ...overrides,
});

const sync = (
  memory: AudioMemory,
  handles: Readonly<Record<string, MockAudio>>,
  next: AudioTransportInput,
): AudioMemory => syncAudioHandles(memory, handles, next);

const playingSources = (
  handles: Readonly<Record<string, MockAudio>>,
): string[] =>
  Object.keys(handles).filter((id) => !handles[id].paused);

describe('story audio transport', () => {
  it('plays from the current offset and does not rewind on later elapsed ticks', () => {
    const track = createMock('track');
    let memory = sync(initialAudioMemory, { track }, input({
      sourceId: 'track',
      isPlaying: true,
    }));

    expect(track.paused).toBe(false);
    expect(track.playCount).toBe(1);
    expect(track.currentTime).toBe(0);

    track.currentTime = 1.75;
    memory = sync(memory, { track }, input({
      sourceId: 'track',
      isPlaying: true,
      elapsedTime: 400,
    }));

    expect(track.currentTime).toBe(1.75);
    expect(track.playCount).toBe(1);
    expect(track.paused).toBe(false);
  });

  it('pauses without seeking', () => {
    const track = createMock('track');
    let memory = sync(initialAudioMemory, { track }, input({
      sourceId: 'track',
      isPlaying: true,
      positionMs: 0,
    }));
    track.currentTime = 2.4;

    memory = sync(memory, { track }, input({
      sourceId: 'track',
      isPlaying: false,
      elapsedTime: 2400,
      positionMs: 0,
    }));

    expect(memory.input && memory.input.isPlaying).toBe(false);
    expect(track.paused).toBe(true);
    expect(track.currentTime).toBe(2.4);
  });

  it('stop pauses and rewinds', () => {
    const track = createMock('track');
    let memory = sync(initialAudioMemory, { track }, input({
      sourceId: 'track',
      isPlaying: true,
    }));
    track.currentTime = 4;

    memory = sync(memory, { track }, input({
      sourceId: 'track',
      isPlaying: false,
      elapsedTime: -1,
      positionMs: -1,
    }));

    expect(track.paused).toBe(true);
    expect(track.currentTime).toBe(0);
    expect(track.playCount).toBe(1);
  });

  it('seek moves a paused element to the elapsed position', () => {
    const track = createMock('track');
    const memory = sync(
      sync(initialAudioMemory, { track }, input({ sourceId: 'track' })),
      { track },
      input({
        sourceId: 'track',
        isPlaying: false,
        elapsedTime: -1,
        positionMs: 4500,
      }),
    );

    expect(memory.pendingSeekSec).toBeNull();
    expect(track.paused).toBe(true);
    expect(track.currentTime).toBe(4.5);
    expect(track.playCount).toBe(0);
  });

  it('play after a seek continues from that offset', () => {
    const track = createMock('track');
    let memory = sync(initialAudioMemory, { track }, input({
      sourceId: 'track',
      positionMs: 4500,
    }));
    expect(track.currentTime).toBe(4.5);

    memory = sync(memory, { track }, input({
      sourceId: 'track',
      isPlaying: true,
      positionMs: 4500,
    }));

    expect(track.paused).toBe(false);
    expect(track.currentTime).toBe(4.5);
  });

  it('a mid-play skip seeks to the new position and keeps playing', () => {
    const track = createMock('track');
    let memory = sync(initialAudioMemory, { track }, input({
      sourceId: 'track',
      isPlaying: true,
      positionMs: 0,
    }));
    track.currentTime = 3;

    memory = sync(memory, { track }, input({
      sourceId: 'track',
      isPlaying: true,
      elapsedTime: -1,
      positionMs: 1500,
    }));

    expect(track.paused).toBe(false);
    expect(track.currentTime).toBe(1.5);
    expect(playingSources({ track })).toEqual(['track']);
  });

  it('track replacement pauses the outgoing element and continues at its offset', () => {
    const outgoing = createMock('outgoing');
    const incoming = createMock('incoming');
    let memory = sync(initialAudioMemory, { outgoing }, input({
      sourceId: 'outgoing',
      isPlaying: true,
    }));
    outgoing.currentTime = 3.25;

    memory = sync(memory, { outgoing, incoming }, input({
      sourceId: 'incoming',
      isPlaying: true,
      elapsedTime: 500,
      positionMs: -1,
    }));

    expect(outgoing.paused).toBe(true);
    expect(outgoing.currentTime).toBe(0);
    expect(incoming.paused).toBe(false);
    expect(incoming.currentTime).toBeCloseTo(3.25);
    expect(playingSources({ outgoing, incoming })).toEqual(['incoming']);
  });

  it('defers play across element replacement until loadedmetadata', () => {
    const outgoing = createMock('outgoing');
    const incoming = createMock('incoming', false);
    let memory = sync(initialAudioMemory, { outgoing }, input({
      sourceId: 'outgoing',
      isPlaying: true,
      positionMs: 0,
    }));
    outgoing.currentTime = 2;

    memory = sync(memory, { outgoing, incoming }, input({
      sourceId: 'incoming',
      isPlaying: true,
      positionMs: 0,
      metadataLoaded: false,
    }));

    expect(outgoing.paused).toBe(true);
    expect(incoming.paused).toBe(true);
    expect(incoming.playCount).toBe(0);
    expect(incoming.currentTime).toBe(0);
    expect(memory.pendingSeekSec).toBe(2);

    incoming.currentTime = 0;
    incoming.readyState = 1;
    memory = sync(memory, { outgoing, incoming }, input({
      sourceId: 'incoming',
      isPlaying: true,
      positionMs: 0,
      metadataLoaded: true,
    }));

    expect(incoming.currentTime).toBe(2);
    expect(incoming.paused).toBe(false);
    expect(incoming.playCount).toBe(1);
    expect(outgoing.paused).toBe(true);
  });

  it('a story or card with no audio stops the previous element', () => {
    const track = createMock('track');
    let memory = sync(initialAudioMemory, { track }, input({
      sourceId: 'track',
      isPlaying: true,
      positionMs: 2000,
    }));
    track.currentTime = 2;

    memory = sync(memory, { track }, input({ sourceId: null }));

    expect(memory.input && memory.input.sourceId).toBeNull();
    expect(track.paused).toBe(true);
    expect(track.currentTime).toBe(0);
    expect(playingSources({ track })).toEqual([]);
  });

  it('a new source while stopped starts paused at 0 and does not play', () => {
    const track = createMock('track');
    sync(initialAudioMemory, { track }, input({
      sourceId: 'track',
      isPlaying: false,
      elapsedTime: -1,
      positionMs: -1,
    }));

    expect(track.paused).toBe(true);
    expect(track.currentTime).toBe(0);
    expect(track.playCount).toBe(0);
  });

  it('a new source while playing starts at the monitor offset and plays', () => {
    const track = createMock('track');
    sync(initialAudioMemory, { track }, input({
      sourceId: 'track',
      isPlaying: true,
      elapsedTime: -1,
      positionMs: 2500,
    }));

    expect(track.currentTime).toBe(2.5);
    expect(track.paused).toBe(false);
  });

  it('unmount pauses and rewinds the active element', () => {
    const track = createMock('track');
    const memory = sync(initialAudioMemory, { track }, input({
      sourceId: 'track',
      isPlaying: true,
      positionMs: 1000,
    }));
    track.currentTime = 1;

    const cleared = stopActiveAudio(memory, { track });

    expect(cleared.input).toBeNull();
    expect(track.paused).toBe(true);
    expect(track.currentTime).toBe(0);
  });

  it('keeps a single audible element across a transport history', () => {
    const first = createMock('first');
    const second = createMock('second', false);
    const handles: Record<string, MockAudio> = { first, second };
    const steps: AudioTransportInput[] = [
      input({ sourceId: 'first', isPlaying: true, positionMs: 0 }),
      input({
        sourceId: 'first',
        isPlaying: false,
        elapsedTime: 800,
        positionMs: 0,
      }),
      input({
        sourceId: 'first',
        isPlaying: true,
        elapsedTime: 800,
        positionMs: 0,
      }),
      input({
        sourceId: 'first',
        isPlaying: true,
        elapsedTime: -1,
        positionMs: 3000,
      }),
      input({
        sourceId: 'second',
        isPlaying: true,
        elapsedTime: -1,
        positionMs: 3000,
        metadataLoaded: false,
      }),
      input({ sourceId: null }),
    ];

    steps.reduce((memory, step) => {
      const next = sync(memory, handles, step);
      expect(playingSources(handles).length).toBeLessThanOrEqual(1);
      if (step.sourceId === null) {
        expect(playingSources(handles)).toEqual([]);
      }
      if (!step.metadataLoaded && step.sourceId) {
        expect(handles[step.sourceId].playCount).toBe(0);
        expect(handles[step.sourceId].paused).toBe(true);
      }
      return next;
    }, initialAudioMemory);

    expect(first.paused).toBe(true);
    expect(first.currentTime).toBe(0);
    expect(second.paused).toBe(true);
    expect(second.playCount).toBe(0);
  });
});

describe('audio timeline position', () => {
  const timeline = {
    stagedActionIds: [0, 1, 2, 3],
    skippedActionIds: [] as number[],
    durations: [1000, 2000, 3000],
  };

  it('sums only the durations before the landed card', () => {
    expect(sumPrecedingDurationMs(timeline.durations, 0)).toBe(0);
    expect(sumPrecedingDurationMs(timeline.durations, 2)).toBe(3000);
    expect(sumPrecedingDurationMs([1000, Number.NaN, 500], 3)).toBe(1500);
  });

  it('while paused, a hidden current card lands on the previous card start', () => {
    expect(
      audioPositionMsForCursor({
        ...timeline,
        skippedActionIds: [3],
        currentStateIndex: 2,
        isPlaying: false,
      }),
    ).toBe(1000);
  });

  it('while playing, hiding the first card skips the 0ms init hop', () => {
    expect(
      audioPositionMsForCursor({
        ...timeline,
        skippedActionIds: [1],
        currentStateIndex: 0,
        isPlaying: true,
      }),
    ).toBe(1000);
  });

  it('returns the stopped sentinel when the hide ends playback', () => {
    expect(
      audioPositionMsForCursor({
        ...timeline,
        skippedActionIds: [1, 2, 3],
        currentStateIndex: 0,
        isPlaying: true,
      }),
    ).toBe(-1);
  });
});

const AudioProbe: React.FC<{
  element: MockAudio | null;
  isPlaying: boolean;
  elapsedTime: number;
  positionMs: number;
}> = ({ element, isPlaying, elapsedTime, positionMs }) => {
  useStoryAudio({
    element,
    isPlaying,
    elapsedTime,
    positionMs,
  });
  return null;
};

describe('useStoryAudio', () => {
  afterEach(() => {
    cleanup();
  });

  it('applies a deferred seek when the element reports loadedmetadata', () => {
    const track = createMock('track', false);
    render(
      <AudioProbe
        element={track}
        isPlaying
        elapsedTime={-1}
        positionMs={2500}
      />,
    );

    expect(track.paused).toBe(true);
    expect(track.currentTime).toBe(0);
    expect(track.playCount).toBe(0);

    track.readyState = 1;
    track.currentTime = 0;
    act(() => {
      track.metadataListeners.forEach((listener) => listener());
    });

    expect(track.currentTime).toBe(2.5);
    expect(track.paused).toBe(false);
    expect(track.playCount).toBe(1);
  });

  it('stops the element when the monitor unmounts', () => {
    const track = createMock('track');
    const rendered = render(
      <AudioProbe element={track} isPlaying elapsedTime={-1} positionMs={1000} />,
    );

    expect(track.paused).toBe(false);
    expect(track.currentTime).toBe(1);

    rendered.unmount();

    expect(track.paused).toBe(true);
    expect(track.currentTime).toBe(0);
  });

  it('pauses the outgoing element when the active element is replaced', () => {
    const outgoing = createMock('outgoing');
    const incoming = createMock('incoming', false);
    const rendered = render(
      <AudioProbe
        element={outgoing}
        isPlaying
        elapsedTime={-1}
        positionMs={0}
      />,
    );
    outgoing.currentTime = 1.2;

    rendered.rerender(
      <AudioProbe
        element={incoming}
        isPlaying
        elapsedTime={200}
        positionMs={0}
      />,
    );

    expect(outgoing.paused).toBe(true);
    expect(outgoing.currentTime).toBe(0);
    expect(incoming.paused).toBe(true);
    expect(incoming.playCount).toBe(0);

    incoming.readyState = 1;
    act(() => {
      incoming.metadataListeners.forEach((listener) => listener());
    });

    expect(incoming.currentTime).toBeCloseTo(1.2);
    expect(incoming.paused).toBe(false);
  });
});
