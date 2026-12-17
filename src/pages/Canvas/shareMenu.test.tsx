import { createMuiTheme, ThemeProvider } from '@material-ui/core';
import { act, fireEvent, render, within } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import React from 'react';
import { DndProvider } from 'react-dnd-cjs';
import HTML5Backend from 'react-dnd-html5-backend-cjs';
import { Provider } from 'react-redux';
import { Route, Router } from 'react-router-dom';
import { createStore } from 'redux';
import { analytics } from 'services';
import {
  createAddStory,
  createSetCurrentStoryId,
  createSetUser,
  initialUser,
  reducer,
} from 'store';
import Canvas from './Canvas';
import { StoryWithId } from './CanvasContext';
import { getShareDestinationUrl } from './shareMenu';

const theme = createMuiTheme();

const makeStory = (
  id: string,
  name: string,
  isPublic = true,
): StoryWithId => ({
  id,
  name,
  authorId: 'user-1',
  isPublic,
  audioId: '',
  audioSrc: '',
  durations: [],
  actions: [],
});

const renderCanvasWithStories = (
  stories: StoryWithId[],
  initialStoryId: string,
) => {
  const store = createStore(reducer);
  store.dispatch(
    createSetUser({
      ...initialUser,
      uid: 'user-1',
      displayName: 'Test Author',
      email: 'author@example.com',
    }),
  );
  stories.forEach((story) => {
    store.dispatch(createAddStory(story));
  });
  store.dispatch(createSetCurrentStoryId({ currentStoryId: initialStoryId }));

  const history = createMemoryHistory({
    initialEntries: [`/canvas/${initialStoryId}`],
  });

  const result = render(
    <Provider store={store}>
      <ThemeProvider theme={theme}>
        <DndProvider backend={HTML5Backend}>
          <Router history={history}>
            <Route path="/canvas/:storyId" component={Canvas} />
          </Router>
        </DndProvider>
      </ThemeProvider>
    </Provider>,
  );

  return {
    ...result,
    store,
    history,
  };
};

const flushTimers = () => {
  act(() => {
    jest.runOnlyPendingTimers();
  });
};

const activateNativeButtonByKey = (
  element: HTMLElement,
  key: 'Enter' | ' ',
) => {
  const keyDownNotPrevented = fireEvent.keyDown(element, { key });
  if (key === 'Enter') {
    if (keyDownNotPrevented && element.tagName === 'BUTTON') {
      fireEvent.click(element);
    }
    fireEvent.keyUp(element, { key });
    return;
  }

  const keyUpNotPrevented = fireEvent.keyUp(element, { key });
  if (keyDownNotPrevented && keyUpNotPrevented && element.tagName === 'BUTTON') {
    fireEvent.click(element);
  }
};

describe('Canvas share menu', () => {
  const originalExecCommand = Object.getOwnPropertyDescriptor(
    document,
    'execCommand',
  );
  const originalCreateRange = Object.getOwnPropertyDescriptor(
    document,
    'createRange',
  );
  const originalGetSelection = Object.getOwnPropertyDescriptor(
    document,
    'getSelection',
  );
  const copiedValues: string[] = [];
  const selectedRanges: { text: string }[] = [];

  beforeEach(() => {
    jest.useFakeTimers();
    window.localStorage.setItem('shouldRunTour', 'false');
    copiedValues.splice(0, copiedValues.length);
    selectedRanges.splice(0, selectedRanges.length);
    jest.spyOn(window, 'open').mockImplementation(() => null);

    Object.defineProperty(document, 'createRange', {
      configurable: true,
      value: () => {
        const rangeState: { text: string } = { text: '' };
        return {
          setStart: () => undefined,
          setEnd: () => undefined,
          commonAncestorContainer: document.body,
          selectNodeContents: (node: Node) => {
            selectedRanges.splice(
              0,
              selectedRanges.length,
              Object.assign(rangeState, { text: node.textContent || '' }),
            );
          },
          getText: () => rangeState.text,
        };
      },
    });

    Object.defineProperty(document, 'getSelection', {
      configurable: true,
      value: () => ({
        rangeCount: selectedRanges.length,
        getRangeAt: (index: number) => selectedRanges[index],
        addRange: (range: { getText?: () => string }) => {
          selectedRanges.splice(0, selectedRanges.length, {
            text: range.getText ? range.getText() : '',
          });
        },
        removeRange: () => {
          selectedRanges.splice(0, selectedRanges.length);
        },
        removeAllRanges: () => {
          selectedRanges.splice(0, selectedRanges.length);
        },
        toString: () =>
          selectedRanges.map((selected) => selected.text).join(''),
      }),
    });

    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: jest.fn((command: string) => {
        if (command === 'copy') {
          const selection = document.getSelection();
          copiedValues.push(selection ? selection.toString() : '');
          return true;
        }
        return false;
      }),
    });
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
    window.localStorage.clear();

    if (originalExecCommand) {
      Object.defineProperty(document, 'execCommand', originalExecCommand);
    } else {
      Reflect.deleteProperty(document, 'execCommand');
    }
    if (originalCreateRange) {
      Object.defineProperty(document, 'createRange', originalCreateRange);
    } else {
      Reflect.deleteProperty(document, 'createRange');
    }
    if (originalGetSelection) {
      Object.defineProperty(document, 'getSelection', originalGetSelection);
    } else {
      Reflect.deleteProperty(document, 'getSelection');
    }
  });

  it('renders one accessible button per share action with no validateDOMNesting warnings', () => {
    const consoleErrorSpy = jest.spyOn(console, 'error');
    const story = makeStory('story-1', 'First Story', true);

    const { container, getByRole } = renderCanvasWithStories(
      [story],
      'story-1',
    );

    const domNestingWarnings = consoleErrorSpy.mock.calls.filter((args) =>
      args.some(
        (arg) => typeof arg === 'string' && arg.includes('validateDOMNesting'),
      ),
    );
    expect(domNestingWarnings).toEqual([]);
    expect(container.querySelectorAll('button button')).toHaveLength(0);

    const dialButton = getByRole('button', { name: 'Share options' });
    expect(dialButton).toHaveAttribute('aria-expanded', 'false');

    const menu = getByRole('menu');
    const items = within(menu).getAllByRole('menuitem');
    expect(items).toHaveLength(6);

    const expectedLabels = [
      'Copy link',
      'Share on Facebook',
      'Share on Twitter',
      'Share on Reddit',
      'Share on Whatsapp',
      'Share on Viber',
    ];

    expectedLabels.forEach((label, index) => {
      const item = items[index];
      expect(item.tagName).toBe('BUTTON');
      expect(item).toHaveAttribute('type', 'button');
      expect(item).toHaveAttribute('aria-label', label);
      expect(item.querySelectorAll('button, a')).toHaveLength(0);
    });
  });

  it('preserves every share destination URL before and after switching stories with one activation per click', () => {
    const storyOne = makeStory('story-1', 'First Story', true);
    const storyTwo = makeStory('story-2', 'Second Story', true);
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => undefined);
    const openSpy = window.open as jest.Mock;

    const { getByRole, store } = renderCanvasWithStories(
      [storyOne, storyTwo],
      'story-1',
    );

    const dialButton = getByRole('button', { name: 'Share options' });
    fireEvent.click(dialButton);
    expect(dialButton).toHaveAttribute('aria-expanded', 'true');

    const destinations = [
      {
        label: 'Share on Facebook',
        method: 'facebook',
        buildUrl: (storyUrl: string) =>
          `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(
            storyUrl,
          )}`,
      },
      {
        label: 'Share on Twitter',
        method: 'twitter',
        buildUrl: (storyUrl: string) =>
          `https://twitter.com/share?url=${encodeURIComponent(storyUrl)}`,
      },
      {
        label: 'Share on Reddit',
        method: 'reddit',
        buildUrl: (storyUrl: string) =>
          `https://www.reddit.com/submit?url=${encodeURIComponent(storyUrl)}`,
      },
      {
        label: 'Share on Whatsapp',
        method: 'whatsapp',
        buildUrl: (storyUrl: string) =>
          `https://web.whatsapp.com/send?text=${encodeURIComponent(storyUrl)}`,
      },
      {
        label: 'Share on Viber',
        method: 'viber',
        buildUrl: (storyUrl: string) =>
          `viber://forward?text=${encodeURIComponent(storyUrl)}`,
      },
    ];

    const storyOneUrl = `${window.location.origin}/canvas/story-1`;
    destinations.forEach(({ label, method, buildUrl }) => {
      openSpy.mockClear();
      logEventSpy.mockClear();

      const item = getByRole('menuitem', { name: label });
      fireEvent.click(item);

      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(openSpy.mock.calls[0][0]).toBe(buildUrl(storyOneUrl));
      expect(logEventSpy).toHaveBeenCalledTimes(1);
      expect(logEventSpy).toHaveBeenCalledWith({
        type: 'share',
        payload: { method },
      });
    });

    // Clicking the icon inside an action also triggers exactly one activation.
    openSpy.mockClear();
    logEventSpy.mockClear();
    const facebookIcon = getByRole('menuitem', {
      name: 'Share on Facebook',
    }).querySelector('svg');
    expect(facebookIcon).not.toBeNull();
    fireEvent.click(facebookIcon as Element);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(logEventSpy).toHaveBeenCalledTimes(1);

    // Switch to story-2 and verify every share destination uses story-2's URL.
    act(() => {
      store.dispatch(createSetCurrentStoryId({ currentStoryId: 'story-2' }));
    });

    const storyTwoUrl = `${window.location.origin}/canvas/story-2`;
    destinations.forEach(({ label, method, buildUrl }) => {
      openSpy.mockClear();
      logEventSpy.mockClear();

      const item = getByRole('menuitem', { name: label });
      fireEvent.click(item);

      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(openSpy.mock.calls[0][0]).toBe(buildUrl(storyTwoUrl));
      expect(logEventSpy).toHaveBeenCalledTimes(1);
      expect(logEventSpy).toHaveBeenCalledWith({
        type: 'share',
        payload: { method },
      });
    });
  });

  it('supports keyboard navigation, single keyboard activation, menu focus, and Escape close', () => {
    const story = makeStory('story-1', 'First Story', true);
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => undefined);
    const openSpy = window.open as jest.Mock;

    const { getByRole } = renderCanvasWithStories([story], 'story-1');

    const dialButton = getByRole('button', { name: 'Share options' });
    act(() => {
      dialButton.focus();
    });
    flushTimers();
    expect(dialButton).toHaveAttribute('aria-expanded', 'true');

    const copyItem = getByRole('menuitem', { name: 'Copy link' });
    const facebookItem = getByRole('menuitem', { name: 'Share on Facebook' });
    const twitterItem = getByRole('menuitem', { name: 'Share on Twitter' });

    fireEvent.keyDown(dialButton, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(copyItem);

    fireEvent.keyDown(copyItem, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(facebookItem);

    const storyUrl = `${window.location.origin}/canvas/story-1`;
    activateNativeButtonByKey(facebookItem, 'Enter');
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy.mock.calls[0][0]).toBe(
      `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(
        storyUrl,
      )}`,
    );
    expect(logEventSpy).toHaveBeenCalledTimes(1);
    expect(logEventSpy).toHaveBeenCalledWith({
      type: 'share',
      payload: { method: 'facebook' },
    });

    openSpy.mockClear();
    logEventSpy.mockClear();

    fireEvent.keyDown(facebookItem, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(twitterItem);

    activateNativeButtonByKey(twitterItem, ' ');
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy.mock.calls[0][0]).toBe(
      `https://twitter.com/share?url=${encodeURIComponent(storyUrl)}`,
    );
    expect(logEventSpy).toHaveBeenCalledTimes(1);
    expect(logEventSpy).toHaveBeenCalledWith({
      type: 'share',
      payload: { method: 'twitter' },
    });

    fireEvent.keyDown(twitterItem, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(facebookItem);

    fireEvent.keyDown(facebookItem, { key: 'Escape' });
    flushTimers();
    expect(document.activeElement).toBe(dialButton);
    expect(dialButton).toHaveAttribute('aria-expanded', 'false');

    // Re-open with Enter on the SpeedDial button and close on blur.
    activateNativeButtonByKey(dialButton, 'Enter');
    expect(dialButton).toHaveAttribute('aria-expanded', 'true');

    fireEvent.blur(dialButton);
    flushTimers();
    expect(dialButton).toHaveAttribute('aria-expanded', 'false');
  });

  it('preserves copy-link behavior and focus via click, icon click, and keyboard across story switches', () => {
    const storyOne = makeStory('story-1', 'First Story', true);
    const storyTwo = makeStory('story-2', 'Second Story', true);
    const logEventSpy = jest
      .spyOn(analytics, 'logEvent')
      .mockImplementation(() => undefined);

    const { getByRole, store } = renderCanvasWithStories(
      [storyOne, storyTwo],
      'story-1',
    );

    const dialButton = getByRole('button', { name: 'Share options' });
    fireEvent.click(dialButton);
    expect(dialButton).toHaveAttribute('aria-expanded', 'true');

    const copyItem = getByRole('menuitem', { name: 'Copy link' });
    act(() => {
      copyItem.focus();
    });

    activateNativeButtonByKey(copyItem, 'Enter');
    expect(copiedValues).toEqual([`${window.location.origin}/canvas/story-1`]);
    expect(document.activeElement).toBe(copyItem);
    expect(dialButton).toHaveAttribute('aria-expanded', 'true');
    expect(store.getState().snackbar.queue).toEqual([
      {
        variant: 'info',
        message: 'Link to story copied',
        duration: 2000,
      },
    ]);
    expect(logEventSpy).toHaveBeenCalledTimes(1);
    expect(logEventSpy).toHaveBeenCalledWith({
      type: 'share',
      payload: { method: 'copy' },
    });

    // Switch to story-2 and verify clicking the inner svg copies story-2's URL once.
    logEventSpy.mockClear();
    act(() => {
      store.dispatch(createSetCurrentStoryId({ currentStoryId: 'story-2' }));
    });

    const copyIcon = copyItem.querySelector('svg');
    expect(copyIcon).not.toBeNull();
    fireEvent.click(copyIcon as Element);

    expect(copiedValues).toEqual([
      `${window.location.origin}/canvas/story-1`,
      `${window.location.origin}/canvas/story-2`,
    ]);
    expect(store.getState().snackbar.queue).toHaveLength(2);
    expect(logEventSpy).toHaveBeenCalledTimes(1);
    expect(logEventSpy).toHaveBeenCalledWith({
      type: 'share',
      payload: { method: 'copy' },
    });
  });

  it('hides share options for private stories and starts closed if republished', () => {
    const privateStory = makeStory('story-private', 'Private Story', false);
    const publicStory = makeStory('story-public', 'Public Story', true);

    const { queryByRole, getByRole, store } = renderCanvasWithStories(
      [privateStory, publicStory],
      'story-public',
    );

    const dialButton = getByRole('button', { name: 'Share options' });
    fireEvent.click(dialButton);
    expect(dialButton).toHaveAttribute('aria-expanded', 'true');

    act(() => {
      store.dispatch(
        createSetCurrentStoryId({ currentStoryId: 'story-private' }),
      );
    });
    expect(queryByRole('button', { name: 'Share options' })).toBeNull();

    act(() => {
      store.dispatch(
        createSetCurrentStoryId({ currentStoryId: 'story-public' }),
      );
    });
    expect(getByRole('button', { name: 'Share options' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('opens on hover, closes on mouse leave, and selects mobile WhatsApp endpoint on mobile user agents', () => {
    const story = makeStory('story-1', 'First Story', true);
    const { getByRole } = renderCanvasWithStories([story], 'story-1');

    const dialButton = getByRole('button', { name: 'Share options' });
    fireEvent.mouseEnter(dialButton);
    flushTimers();
    expect(dialButton).toHaveAttribute('aria-expanded', 'true');

    fireEvent.mouseLeave(dialButton);
    expect(dialButton).toHaveAttribute('aria-expanded', 'false');

    expect(
      getShareDestinationUrl(
        'whatsapp',
        'https://example.test/canvas/story-1',
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      ),
    ).toBe(
      `https://api.whatsapp.com/send?text=${encodeURIComponent(
        'https://example.test/canvas/story-1',
      )}`,
    );
  });
});
