import { act, cleanup, fireEvent, render } from '@testing-library/react';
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
import Timeline from './DevTools';
import { Action, createSetPosition, store } from './store';
import { ActionCreators } from './utils';

const { liftedStore } = store;

const makeAction = (x: number): Action => createSetPosition({ x, y: 0 });

const makeStory = (
  id: string,
  durations: number[],
  actions: Action[] = durations.map((_, index) => makeAction((index + 1) * 10)),
): StoryWithId => ({
  ...initialStoryState,
  id,
  name: `Story ${id}`,
  actions,
  durations,
});

interface HarnessState {
  isPlaying: boolean;
  elapsedTime: number;
  totalElapsedTime: number;
  durations: number[];
  currentStoryId: string;
  currentStory: StoryWithId | null;
}

interface HarnessProps {
  initialStory: StoryWithId;
  onStateChange: (state: HarnessState) => void;
  onDeleteAllRegistered?: (fn: () => void) => void;
  externalStory?: StoryWithId | null;
  externalDurations?: number[];
}

const PlaybackHarness: React.FC<HarnessProps> = ({
  initialStory,
  onStateChange,
  onDeleteAllRegistered,
  externalStory,
  externalDurations,
}) => {
  const activeStory =
    externalStory !== undefined ? externalStory : initialStory;
  const [isPlaying, setIsPlaying] = React.useState(false);
  const [elapsedTime, setElapsedTime] = React.useState(initialElapsedTime);
  const [totalElapsedTime, setTotalElapsedTime] = React.useState(
    initialElapsedTime,
  );
  const [durations, setDurations] = React.useState(
    externalDurations !== undefined
      ? externalDurations
      : initialStory.durations,
  );
  const [storyMonitorState, setStoryMonitorState] = React.useState(
    initialCanvasContext.storyMonitorState,
  );

  React.useEffect(() => {
    if (externalDurations !== undefined) {
      setDurations(externalDurations);
    }
  }, [externalDurations]);

  React.useEffect(() => {
    onStateChange({
      isPlaying,
      elapsedTime,
      totalElapsedTime,
      durations,
      currentStoryId: activeStory ? activeStory.id : '',
      currentStory: activeStory,
    });
  }, [
    isPlaying,
    elapsedTime,
    totalElapsedTime,
    durations,
    activeStory,
    onStateChange,
  ]);

  const setDeleteAll = React.useCallback(
    (fn: () => void) => {
      if (onDeleteAllRegistered) {
        onDeleteAllRegistered(fn);
      }
    },
    [onDeleteAllRegistered],
  );

  return (
    <Context.Provider value={{ deleteAll: () => {}, setDeleteAll }}>
      <CanvasContext.Provider
        value={{
          ...initialCanvasContext,
          isAuthor: true,
          currentStoryId: activeStory ? activeStory.id : '',
          currentStory: activeStory,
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
        <Timeline />
      </CanvasContext.Provider>
    </Context.Provider>
  );
};

const setupPlayback = (initialStory: StoryWithId) => {
  const stateHistory: HarnessState[] = [];
  const deleteAllHandlers: Array<() => void> = [];

  const handleStateChange = (next: HarnessState) => {
    stateHistory.push(next);
  };

  const handleDeleteAllRegistered = (fn: () => void) => {
    deleteAllHandlers.push(fn);
  };

  const rendered = render(
    <PlaybackHarness
      initialStory={initialStory}
      onStateChange={handleStateChange}
      onDeleteAllRegistered={handleDeleteAllRegistered}
    />,
  );

  const getState = (): HarnessState => stateHistory[stateHistory.length - 1];
  const getDeleteAll = () => deleteAllHandlers[deleteAllHandlers.length - 1];

  const replaceStory = (nextStory: StoryWithId | null) => {
    rendered.rerender(
      <PlaybackHarness
        initialStory={initialStory}
        externalStory={nextStory}
        onStateChange={handleStateChange}
        onDeleteAllRegistered={handleDeleteAllRegistered}
      />,
    );
  };

  const updateDurations = (nextDurations: number[]) => {
    rendered.rerender(
      <PlaybackHarness
        initialStory={initialStory}
        externalDurations={nextDurations}
        onStateChange={handleStateChange}
        onDeleteAllRegistered={handleDeleteAllRegistered}
      />,
    );
  };

  const getPlayButton = () => rendered.getByLabelText('Play story');
  const getPauseButton = () => rendered.getByLabelText('Pause story');
  const getStopButton = () => rendered.getByLabelText('Stop story');

  const jumpTo = (actionId: number) => {
    act(() => {
      liftedStore.dispatch(ActionCreators.jumpToAction(actionId));
    });
  };

  const toggleAction = (actionId: number) => {
    act(() => {
      liftedStore.dispatch(ActionCreators.toggleAction(actionId));
    });
  };

  return {
    ...rendered,
    getState,
    getDeleteAll,
    replaceStory,
    updateDurations,
    getPlayButton,
    getPauseButton,
    getStopButton,
    jumpTo,
    toggleAction,
  };
};

describe('StoryMonitor playback adapter', () => {
  const originalScrollBy = Element.prototype.scrollBy;

  beforeEach(() => {
    jest.useFakeTimers();
    Element.prototype.scrollBy = jest.fn(); // eslint-disable-line immutable/no-mutation
    liftedStore.dispatch(ActionCreators.reset());
  });

  afterEach(async () => {
    await cleanup();
    jest.clearAllTimers();
    liftedStore.dispatch(ActionCreators.reset());
    jest.useRealTimers();
    jest.restoreAllMocks();
    Element.prototype.scrollBy = originalScrollBy; // eslint-disable-line immutable/no-mutation
  });

  const createClock = (startMs = 10000) => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(startMs);
    const advance = (ms: number) => {
      const nextNow = Date.now() + ms;
      nowSpy.mockReturnValue(nextNow);
      act(() => {
        jest.advanceTimersByTime(ms);
      });
    };
    return { advance, nowSpy };
  };

  it.each([false, true])(
    'deletes the selected block and its edits with another card hovered: %s',
    (hoverOther) => {
      const image = (id: string): Action => ({
        type: 'create',
        payload: {
          type: 'image',
          payload: {
            id,
            top: 0,
            left: 0,
            width: 100,
            height: 100,
            block: { name: 'scene.png', downloadUrl: `media://image/${id}` },
          },
        },
      });
      const harness = setupPlayback(
        makeStory(
          'delete',
          [100, 200, 300, 400, 0],
          [
            image('a'),
            {
              type: 'update/move',
              payload: { payload: { id: 'a', top: 5, left: 5 } },
            },
            image('b'),
            makeAction(10),
            makeAction(20),
          ],
        ),
      );
      harness.jumpTo(2);
      harness.toggleAction(3);
      const cards = harness.container.querySelectorAll('.action-card');
      if (hoverOther) fireEvent.mouseEnter(cards[2]);
      fireEvent.click(harness.getAllByTitle('Delete action')[0]);
      const {
        stagedActionIds,
        currentStateIndex,
        skippedActionIds,
      } = liftedStore.getState();
      expect(stagedActionIds).toEqual([0, 3, 4, 5]);
      expect(skippedActionIds).toEqual([3]);
      expect(stagedActionIds[currentStateIndex]).toBe(4);
      expect(harness.getState().durations).toEqual([300, 400, 0]);
    },
  );

  it('moves back to the previous action and then to the start when deleting the last card', () => {
    const harness = setupPlayback(makeStory('last', [100, 0]));
    harness.jumpTo(2);
    fireEvent.click(harness.getAllByTitle('Delete action')[1]);
    expect(liftedStore.getState().currentStateIndex).toBe(1);
    expect(harness.getState().durations).toEqual([0]);
    fireEvent.click(harness.getByTitle('Delete action'));
    expect(liftedStore.getState().stagedActionIds).toEqual([0]);
    expect(liftedStore.getState().currentStateIndex).toBe(0);
    expect(harness.getState().durations).toEqual([]);
  });

  it('reproduces and eliminates pause drift across repeated pause/resume cycles', () => {
    const clock = createClock(10000);
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 0]);
    const harness = setupPlayback(story);

    harness.jumpTo(1);
    expect(liftedStore.getState().currentStateIndex).toBe(1);

    fireEvent.click(harness.getPlayButton());
    expect(harness.getState().isPlaying).toBe(true);

    clock.advance(400);
    fireEvent.click(harness.getPauseButton());

    expect(harness.getState().isPlaying).toBe(false);
    expect(harness.getState().elapsedTime).toBe(400);

    clock.advance(4600);
    expect(liftedStore.getState().currentStateIndex).toBe(1);

    fireEvent.click(harness.getPlayButton());
    clock.advance(250);
    fireEvent.click(harness.getPauseButton());

    expect(harness.getState().elapsedTime).toBe(650);

    clock.advance(4750);
    expect(liftedStore.getState().currentStateIndex).toBe(1);

    fireEvent.click(harness.getPlayButton());
    clock.advance(349);
    expect(liftedStore.getState().currentStateIndex).toBe(1);

    clock.advance(1);
    expect(liftedStore.getState().currentStateIndex).toBe(2);
    expect(harness.getState().elapsedTime).toBe(initialElapsedTime);

    clock.advance(1999);
    expect(liftedStore.getState().currentStateIndex).toBe(2);

    clock.advance(1);
    expect(liftedStore.getState().currentStateIndex).toBe(3);
    expect(harness.getState().isPlaying).toBe(false);
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(1);
  });

  it('keeps pause at 0ms pausable and stoppable, and resets elapsed on step advance', () => {
    const clock = createClock(10000);
    jest.spyOn(analytics, 'logEvent').mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 0]);
    const harness = setupPlayback(story);

    harness.jumpTo(1);
    fireEvent.click(harness.getPlayButton());

    fireEvent.click(harness.getPauseButton());

    expect(harness.getState().isPlaying).toBe(false);
    expect(harness.getState().elapsedTime).toBe(0);
    expect(harness.getStopButton()).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );

    clock.advance(5000);
    expect(liftedStore.getState().currentStateIndex).toBe(1);

    fireEvent.click(harness.getPlayButton());
    clock.advance(999);
    expect(liftedStore.getState().currentStateIndex).toBe(1);

    clock.advance(1);
    expect(liftedStore.getState().currentStateIndex).toBe(2);
    expect(harness.getState().elapsedTime).toBe(initialElapsedTime);
  });

  it('keeps pause at 1ms stoppable and resets elapsed on advance', () => {
    const clock = createClock(10000);
    jest.spyOn(analytics, 'logEvent').mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 0]);
    const harness = setupPlayback(story);

    harness.jumpTo(1);
    fireEvent.click(harness.getPlayButton());
    clock.advance(1);
    fireEvent.click(harness.getPauseButton());

    expect(harness.getState().elapsedTime).toBe(1);
    expect(harness.getStopButton()).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );

    fireEvent.click(harness.getPlayButton());
    clock.advance(998);
    expect(liftedStore.getState().currentStateIndex).toBe(1);

    clock.advance(1);
    expect(liftedStore.getState().currentStateIndex).toBe(2);
    expect(harness.getState().elapsedTime).toBe(initialElapsedTime);
  });

  it('logs completeStory strictly once on terminal arrival', () => {
    const clock = createClock(10000);
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 0]);
    const harness = setupPlayback(story);

    harness.jumpTo(1);
    fireEvent.click(harness.getPlayButton());

    clock.advance(1000);
    expect(liftedStore.getState().currentStateIndex).toBe(2);
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(0);

    clock.advance(2000);
    expect(liftedStore.getState().currentStateIndex).toBe(3);
    expect(harness.getState().isPlaying).toBe(false);
    expect(harness.getState().elapsedTime).toBe(initialElapsedTime);
    expect(harness.getPlayButton()).toHaveAttribute('aria-disabled', 'true');
    expect(harness.getStopButton()).toHaveAttribute('aria-disabled', 'true');

    clock.advance(10000);
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(1);

    // Seeking back to the first action allows replaying cleanly and completing once again
    harness.jumpTo(1);
    fireEvent.click(harness.getPlayButton());
    clock.advance(1000);
    expect(liftedStore.getState().currentStateIndex).toBe(2);
    clock.advance(2000);
    expect(liftedStore.getState().currentStateIndex).toBe(3);
    expect(harness.getState().isPlaying).toBe(false);
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(2);
  });

  it('cancels pending timers on stop while playing or paused without stale jumps or completion', () => {
    const clock = createClock(10000);
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 0]);
    const harness = setupPlayback(story);

    harness.jumpTo(1);
    fireEvent.click(harness.getPlayButton());
    clock.advance(400);

    fireEvent.click(harness.getStopButton());
    expect(harness.getState().isPlaying).toBe(false);
    expect(harness.getState().elapsedTime).toBe(initialElapsedTime);
    expect(harness.getStopButton()).toHaveAttribute('aria-disabled', 'true');

    clock.advance(5000);
    expect(liftedStore.getState().currentStateIndex).toBe(1);
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(0);

    fireEvent.click(harness.getPlayButton());
    clock.advance(999);
    expect(liftedStore.getState().currentStateIndex).toBe(1);
    clock.advance(1);
    expect(liftedStore.getState().currentStateIndex).toBe(2);

    clock.advance(500);
    fireEvent.click(harness.getPauseButton());
    expect(harness.getState().elapsedTime).toBe(500);

    fireEvent.click(harness.getStopButton());
    expect(harness.getState().elapsedTime).toBe(initialElapsedTime);
    expect(harness.getStopButton()).toHaveAttribute('aria-disabled', 'true');

    clock.advance(5000);
    expect(liftedStore.getState().currentStateIndex).toBe(2);
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(0);
  });

  it('handles skipped actions during playback and cancels pending timer if next active action becomes skipped', () => {
    const clock = createClock(10000);
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 0]);
    const harness = setupPlayback(story);

    harness.jumpTo(1);
    harness.toggleAction(2);

    fireEvent.click(harness.getPlayButton());
    clock.advance(1000);

    expect(liftedStore.getState().currentStateIndex).toBe(3);
    expect(harness.getState().isPlaying).toBe(false);
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(1);

    // Now start playing A1 -> A3 and skip A3 mid-play while timer is pending
    harness.jumpTo(1);
    fireEvent.click(harness.getPlayButton());
    clock.advance(400);

    const dispatchSpy = jest.spyOn(liftedStore, 'dispatch');
    harness.toggleAction(3);
    dispatchSpy.mockClear();

    clock.advance(2000);
    expect(liftedStore.getState().currentStateIndex).toBe(1);
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it('preserves playing from @@INIT after skipping the first card with 0ms delay and disables play at terminal and all-skipped states', () => {
    const clock = createClock(10000);
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 5000]);
    const harness = setupPlayback(story);

    // Terminal position right after loading story
    expect(liftedStore.getState().currentStateIndex).toBe(3);
    expect(harness.getPlayButton()).toHaveAttribute('aria-disabled', 'true');

    // Click first card to set cursor to A1, then skip via Toggle visibility -> @@INIT (0)
    const cards = harness.container.querySelectorAll('.action-card');
    fireEvent.click(cards[0]);
    expect(liftedStore.getState().currentStateIndex).toBe(1);

    const firstCardToggle = cards[0].querySelector('[title="Toggle visibility"]');
    expect(firstCardToggle).not.toBeNull();
    fireEvent.click(firstCardToggle as Element);
    expect(liftedStore.getState().currentStateIndex).toBe(0);
    expect(liftedStore.getState().skippedActionIds).toEqual([1]);

    // Play from @@INIT should advance to A2 at 0ms instead of wrapping to durations[2] (5000ms)
    expect(harness.getPlayButton()).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    fireEvent.click(harness.getPlayButton());
    clock.advance(0);
    expect(liftedStore.getState().currentStateIndex).toBe(2);

    // Continues with A2's 2000ms duration to A3 and completes once
    clock.advance(1999);
    expect(liftedStore.getState().currentStateIndex).toBe(2);
    clock.advance(1);
    expect(liftedStore.getState().currentStateIndex).toBe(3);
    expect(harness.getState().isPlaying).toBe(false);
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(1);

    // All-skipped at @@INIT disables Play
    harness.toggleAction(2);
    harness.toggleAction(3);
    harness.jumpTo(0);
    expect(liftedStore.getState().currentStateIndex).toBe(0);
    expect(liftedStore.getState().skippedActionIds.slice().sort()).toEqual([
      1,
      2,
      3,
    ]);
    expect(harness.getPlayButton()).toHaveAttribute('aria-disabled', 'true');
  });

  it('advances immediately at 0ms from @@INIT without wrapping to a nonzero last duration', () => {
    const clock = createClock(10000);
    jest.spyOn(analytics, 'logEvent').mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 5000]);
    const harness = setupPlayback(story);

    harness.toggleAction(1);
    harness.jumpTo(0);
    expect(liftedStore.getState().currentStateIndex).toBe(0);

    fireEvent.click(harness.getPlayButton());
    clock.advance(0);
    expect(liftedStore.getState().currentStateIndex).toBe(2);
  });

  it('cancels pending timer on unmount so no stale jump or state update runs', () => {
    const clock = createClock(10000);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 0]);
    const harness = setupPlayback(story);

    harness.jumpTo(1);
    fireEvent.click(harness.getPlayButton());
    clock.advance(400);

    const dispatchSpy = jest.spyOn(liftedStore, 'dispatch');
    harness.unmount();

    clock.advance(5000);
    expect(liftedStore.getState().currentStateIndex).toBe(1);
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('cancels pending timer on story replacement without dispatching a stale jump onto the new story', () => {
    const clock = createClock(10000);
    jest.spyOn(analytics, 'logEvent').mockImplementation(() => {});
    const story1 = makeStory('s1', [1000, 0]);
    const story2 = makeStory('s2', [1500, 2500, 0]);
    const harness = setupPlayback(story1);

    harness.jumpTo(1);
    fireEvent.click(harness.getPlayButton());
    clock.advance(400);

    harness.replaceStory(story2);
    expect(liftedStore.getState().currentStateIndex).toBe(3);

    const dispatchSpy = jest.spyOn(liftedStore, 'dispatch');
    clock.advance(5000);
    expect(liftedStore.getState().currentStateIndex).toBe(3);
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it('stops playback on story replacement without logging a false completeStory event', () => {
    const clock = createClock(10000);
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => {});
    const story1 = makeStory('s1', [1000, 0]);
    const story2 = makeStory('s2', [1500, 2500, 0]);
    const harness = setupPlayback(story1);

    harness.jumpTo(1);
    fireEvent.click(harness.getPlayButton());
    clock.advance(400);

    harness.replaceStory(story2);

    expect(harness.getState().isPlaying).toBe(false);
    expect(harness.getState().elapsedTime).toBe(initialElapsedTime);
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(0);

    clock.advance(5000);
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(0);
  });

  it('cancels pending timer when duration changes mid-play instead of firing duplicate jumps', () => {
    const clock = createClock(10000);
    jest.spyOn(analytics, 'logEvent').mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 0]);
    const harness = setupPlayback(story);

    harness.jumpTo(1);
    fireEvent.click(harness.getPlayButton());
    clock.advance(400);

    harness.updateDurations([3000, 2000, 0]);

    // Old 1000ms timer would have fired at +600ms (total 1000ms)
    clock.advance(700);
    expect(liftedStore.getState().currentStateIndex).toBe(1);

    // Advances after the updated 3000ms duration completes
    clock.advance(2300);
    expect(liftedStore.getState().currentStateIndex).toBe(2);
  });

  it('ignores a stale timer callback even if invoked after cancellation', () => {
    createClock(10000);
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => {});
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const story = makeStory('s1', [1000, 2000, 0]);
    const harness = setupPlayback(story);

    harness.jumpTo(1);
    setTimeoutSpy.mockClear();
    fireEvent.click(harness.getPlayButton());

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    const scheduledCallback = setTimeoutSpy.mock.calls[0][0] as () => void;

    fireEvent.click(harness.getStopButton());

    const dispatchSpy = jest.spyOn(liftedStore, 'dispatch');
    act(() => {
      scheduledCallback();
    });

    expect(liftedStore.getState().currentStateIndex).toBe(1);
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(0);
  });

  it('cancels pending timer when context deleteAll runs while playing', () => {
    const clock = createClock(10000);
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 0]);
    const harness = setupPlayback(story);

    harness.jumpTo(1);
    fireEvent.click(harness.getPlayButton());
    clock.advance(400);

    act(() => {
      harness.getDeleteAll()();
    });

    expect(harness.getState().isPlaying).toBe(false);
    expect(liftedStore.getState().currentStateIndex).toBe(0);

    clock.advance(5000);
    expect(liftedStore.getState().currentStateIndex).toBe(0);
    expect(
      logEventSpy.mock.calls.filter(([e]) => e.type === 'completeStory'),
    ).toHaveLength(0);
  });

  it('publishes the audio offset for seek, stop, and a hidden current card', () => {
    const clock = createClock(10000);
    jest.spyOn(analytics, 'logEvent').mockImplementation(() => {});
    const story = makeStory('s1', [1000, 2000, 3000]);
    const harness = setupPlayback(story);
    const cards = () => harness.container.querySelectorAll('.action-card');

    fireEvent.click(cards()[1]);
    expect(liftedStore.getState().currentStateIndex).toBe(2);
    expect(harness.getState().totalElapsedTime).toBe(1000);

    fireEvent.click(harness.getPlayButton());
    expect(harness.getState().isPlaying).toBe(true);
    clock.advance(250);
    fireEvent.click(harness.getStopButton());
    expect(harness.getState().isPlaying).toBe(false);
    expect(harness.getState().elapsedTime).toBe(initialElapsedTime);
    expect(harness.getState().totalElapsedTime).toBe(initialElapsedTime);

    fireEvent.click(cards()[2]);
    expect(harness.getState().totalElapsedTime).toBe(3000);
    const toggle = cards()[2].querySelector('[title="Toggle visibility"]');
    expect(toggle).not.toBeNull();
    fireEvent.click(toggle as Element);

    expect(liftedStore.getState().currentStateIndex).toBe(2);
    expect(harness.getState().isPlaying).toBe(false);
    expect(harness.getState().totalElapsedTime).toBe(1000);

    fireEvent.click(toggle as Element);
    fireEvent.click(cards()[0]);
    expect(harness.getState().totalElapsedTime).toBe(0);
    fireEvent.click(harness.getPlayButton());
    const hideFirst = cards()[0].querySelector('[title="Toggle visibility"]');
    fireEvent.click(hideFirst as Element);
    clock.advance(0);

    expect(liftedStore.getState().currentStateIndex).toBe(2);
    expect(harness.getState().isPlaying).toBe(true);
    expect(harness.getState().totalElapsedTime).toBe(1000);
  });
});
