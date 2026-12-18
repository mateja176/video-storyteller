import { createMuiTheme, ThemeProvider } from '@material-ui/core';
import { act, fireEvent, render } from '@testing-library/react';
import { ContentState, convertToRaw } from 'draft-js';
import { createMemoryHistory } from 'history';
import { ResizeDirection } from 're-resizable';
import React from 'react';
import { DndProvider } from 'react-dnd-cjs';
import HTML5Backend from 'react-dnd-html5-backend-cjs';
import { Provider } from 'react-redux';
import { Route, Router } from 'react-router-dom';
import { createStore } from 'redux';
import {
  createAddStory,
  createSetCurrentStoryId,
  createSetUser,
  initialUser,
  reducer as rootReducer,
} from 'store';
import Canvas from './Canvas';
import { StoryWithId } from './CanvasContext';
import { computeResizedBounds, ResizeBounds } from './resize';
import Rnd from './Rnd';
import {
  createCreateAction,
  createSetZoom,
  createUpdateMove,
  createUpdateResize,
  selectBlockStates,
  selectTransform,
  store as canvasStore,
} from './store';
import blockStatesReducer, { initialState } from './store/blockStates';
import { ActionCreators } from './utils';

const handleStyleMatchers: Record<
  ResizeDirection,
  (style: CSSStyleDeclaration) => boolean
> = {
  top: (style) => style.cursor === 'row-resize' && style.top === '-5px',
  right: (style) => style.cursor === 'col-resize' && style.right === '-5px',
  bottom: (style) => style.cursor === 'row-resize' && style.bottom === '-5px',
  left: (style) => style.cursor === 'col-resize' && style.left === '-5px',
  topRight: (style) => style.cursor === 'ne-resize',
  bottomRight: (style) => style.cursor === 'se-resize',
  bottomLeft: (style) => style.cursor === 'sw-resize',
  topLeft: (style) => style.cursor === 'nw-resize',
};

const getResizeHandle = (
  container: HTMLElement,
  direction: ResizeDirection,
): HTMLElement => {
  const matcher = handleStyleMatchers[direction];
  const handle = Array.from(container.querySelectorAll('span > div')).find(
    (node) => node instanceof HTMLElement && matcher(node.style),
  );

  if (!(handle instanceof HTMLElement)) {
    throw new Error(`Resize handle not found for direction "${direction}"`);
  }

  return handle;
};

const readInlineBounds = (element: HTMLElement): ResizeBounds => ({
  left: parseFloat(element.style.left),
  top: parseFloat(element.style.top),
  width: parseFloat(element.style.width),
  height: parseFloat(element.style.height),
});

const attachLayoutSizeGetters = (element: HTMLElement) => {
  Object.defineProperty(element, 'offsetWidth', {
    configurable: true,
    get: () => parseFloat(element.style.width) || 0,
  });
  Object.defineProperty(element, 'offsetHeight', {
    configurable: true,
    get: () => parseFloat(element.style.height) || 0,
  });
};

interface HarnessProps {
  initialBounds: ResizeBounds;
  scale: number;
  lockAspectRatio?: boolean;
  onDragBegin?: jest.Mock;
  onDragEnd?: jest.Mock;
  onResizeStartProp?: jest.Mock;
  onResizeStopProp?: jest.Mock;
}

const RndHarness: React.FC<HarnessProps> = ({
  initialBounds,
  scale,
  lockAspectRatio = true,
  onDragBegin = jest.fn(),
  onDragEnd = jest.fn(),
  onResizeStartProp = jest.fn(),
  onResizeStopProp = jest.fn(),
}) => {
  const [bounds, setBounds] = React.useState<ResizeBounds>(initialBounds);

  return (
    <DndProvider backend={HTML5Backend}>
      <Rnd
        data-testid="rnd-block"
        scale={scale}
        canDrag
        enableResizing
        lockAspectRatio={lockAspectRatio}
        style={{
          position: 'absolute',
          left: bounds.left,
          top: bounds.top,
          width: bounds.width,
          height: bounds.height,
        }}
        begin={() => {
          onDragBegin();
        }}
        end={() => {
          onDragEnd();
        }}
        onResizeStart={(e, dir, elementRef) => {
          return onResizeStartProp(e, dir, elementRef);
        }}
        onResizeStop={(e, dir, elementRef, delta) => {
          onResizeStopProp(e, dir, elementRef, delta);
          if (delta.width || delta.height) {
            setBounds((current) => computeResizedBounds(current, dir, delta));
          }
        }}
      >
        <div data-testid="rnd-content" style={{ width: '100%', height: '100%' }}>
          block
        </div>
      </Rnd>
    </DndProvider>
  );
};

describe('computeResizedBounds', () => {
  const initial: ResizeBounds = {
    left: 200,
    top: 150,
    width: 80,
    height: 40,
  };
  const scales = [0.5, 1, 1.5, 2];

  const directions: ReadonlyArray<{
    direction: ResizeDirection;
    delta: { width: number; height: number };
    anchorX: 'left' | 'right';
    anchorY: 'top' | 'bottom';
  }> = [
    { direction: 'top', delta: { width: 20, height: 10 }, anchorX: 'left', anchorY: 'bottom' },
    { direction: 'right', delta: { width: 20, height: 10 }, anchorX: 'left', anchorY: 'top' },
    { direction: 'bottom', delta: { width: 20, height: 10 }, anchorX: 'left', anchorY: 'top' },
    { direction: 'left', delta: { width: 20, height: 10 }, anchorX: 'right', anchorY: 'top' },
    { direction: 'topLeft', delta: { width: 20, height: 10 }, anchorX: 'right', anchorY: 'bottom' },
    { direction: 'topRight', delta: { width: 20, height: 10 }, anchorX: 'left', anchorY: 'bottom' },
    { direction: 'bottomLeft', delta: { width: 20, height: 10 }, anchorX: 'right', anchorY: 'top' },
    { direction: 'bottomRight', delta: { width: 20, height: 10 }, anchorX: 'left', anchorY: 'top' },
  ];

  test.each(directions)(
    'preserves opposite anchor for $direction when growing and shrinking across zoom levels',
    ({ direction, delta, anchorX, anchorY }) => {
      const cases = [
        delta,
        { width: -delta.width, height: -delta.height },
      ];

      cases.forEach((caseDelta) => {
        const next = computeResizedBounds(initial, direction, caseDelta);

        expect(next.width).toBe(initial.width + caseDelta.width);
        expect(next.height).toBe(initial.height + caseDelta.height);

        const initialAnchorX =
          anchorX === 'right' ? initial.left + initial.width : initial.left;
        const nextAnchorX =
          anchorX === 'right' ? next.left + next.width : next.left;
        const initialAnchorY =
          anchorY === 'bottom' ? initial.top + initial.height : initial.top;
        const nextAnchorY =
          anchorY === 'bottom' ? next.top + next.height : next.top;

        expect(nextAnchorX).toBe(initialAnchorX);
        expect(nextAnchorY).toBe(initialAnchorY);

        scales.forEach((scale) => {
          const panX = 35;
          const panY = -20;
          expect(panX + nextAnchorX * scale).toBeCloseTo(
            panX + initialAnchorX * scale,
            6,
          );
          expect(panY + nextAnchorY * scale).toBeCloseTo(
            panY + initialAnchorY * scale,
            6,
          );
        });
      });
    },
  );

  test('clamps dimensions at zero while keeping the opposite anchor fixed', () => {
    const next = computeResizedBounds(initial, 'topLeft', {
      width: -200,
      height: -100,
    });

    expect(next).toEqual({
      left: initial.left + initial.width,
      top: initial.top + initial.height,
      width: 0,
      height: 0,
    });
  });

  test('leaves left and top unchanged when direction is null', () => {
    const next = computeResizedBounds(initial, null, { width: 0, height: 0 });

    expect(next).toEqual(initial);
  });
});

describe('Rnd resize and drag lifecycle', () => {
  test.each([
    { scale: 1, screenDragX: -24, screenDragY: -24, expectedDelta: 24 },
    { scale: 0.5, screenDragX: -12, screenDragY: -12, expectedDelta: 24 },
    { scale: 1.5, screenDragX: -36, screenDragY: -36, expectedDelta: 24 },
  ])(
    'keeps opposite corner fixed during preview and stop at scale=$scale, clears preview delta, and allows dragging afterward',
    ({ scale, screenDragX, screenDragY, expectedDelta }) => {
      const initialBounds: ResizeBounds = {
        left: 200,
        top: 150,
        width: 64,
        height: 64,
      };
      const onDragBegin = jest.fn();
      const onDragEnd = jest.fn();
      const onResizeStopProp = jest.fn();

      const { container, getByTestId } = render(
        <RndHarness
          initialBounds={initialBounds}
          scale={scale}
          lockAspectRatio
          onDragBegin={onDragBegin}
          onDragEnd={onDragEnd}
          onResizeStopProp={onResizeStopProp}
        />,
      );

      const outer = getByTestId('rnd-block');
      const resizable = outer.firstElementChild as HTMLElement;
      attachLayoutSizeGetters(resizable);

      const topLeftHandle = getResizeHandle(container, 'topLeft');
      fireEvent.mouseDown(topLeftHandle, {
        clientX: 300,
        clientY: 250,
        which: 1,
      });

      // Dragging must stay disabled while actively resizing.
      fireEvent.dragStart(outer, { clientX: 310, clientY: 260 });
      expect(onDragBegin).not.toHaveBeenCalled();

      // Live preview during topLeft resize must keep the bottom-right corner fixed.
      fireEvent(
        window,
        new MouseEvent('mousemove', {
          clientX: 300 + screenDragX,
          clientY: 250 + screenDragY,
          bubbles: true,
        }),
      );

      const previewBounds = readInlineBounds(outer);
      expect(previewBounds).toEqual({
        left: initialBounds.left - expectedDelta,
        top: initialBounds.top - expectedDelta,
        width: initialBounds.width + expectedDelta,
        height: initialBounds.height + expectedDelta,
      });
      expect(previewBounds.left + previewBounds.width).toBe(
        initialBounds.left + initialBounds.width,
      );
      expect(previewBounds.top + previewBounds.height).toBe(
        initialBounds.top + initialBounds.height,
      );

      // Stop resize: preview delta clears cleanly (no double-delta) and resizing resets to false.
      fireEvent(
        window,
        new MouseEvent('mouseup', {
          clientX: 300 + screenDragX,
          clientY: 250 + screenDragY,
          bubbles: true,
        }),
      );

      expect(onResizeStopProp).toHaveBeenCalledTimes(1);
      expect(onResizeStopProp.mock.calls[0][1]).toBe('topLeft');
      expect(onResizeStopProp.mock.calls[0][3]).toEqual({
        width: expectedDelta,
        height: expectedDelta,
      });

      const finalBounds = readInlineBounds(outer);
      expect(finalBounds).toEqual(previewBounds);
      expect(resizable.style.width).toBe(`${finalBounds.width}px`);
      expect(resizable.style.height).toBe(`${finalBounds.height}px`);

      // Subsequent dragging must immediately work and preserve resized dimensions.
      fireEvent.dragStart(outer, { clientX: 310, clientY: 260 });
      expect(onDragBegin).toHaveBeenCalledTimes(1);
      fireEvent.dragEnd(outer);
      expect(onDragEnd).toHaveBeenCalledTimes(1);
      expect(readInlineBounds(outer)).toEqual(finalBounds);
    },
  );

  test.each([
    { direction: 'top' as ResizeDirection, dx: 0, dy: -20, anchorX: 'left', anchorY: 'bottom' },
    { direction: 'left' as ResizeDirection, dx: -20, dy: 0, anchorX: 'right', anchorY: 'top' },
    { direction: 'topRight' as ResizeDirection, dx: 20, dy: -20, anchorX: 'left', anchorY: 'bottom' },
    { direction: 'bottomLeft' as ResizeDirection, dx: -20, dy: 20, anchorX: 'right', anchorY: 'top' },
    { direction: 'bottomRight' as ResizeDirection, dx: 20, dy: 20, anchorX: 'left', anchorY: 'top' },
  ])(
    'preserves opposite anchor for $direction handle during preview and stop',
    ({ direction, dx, dy, anchorX, anchorY }) => {
      const initialBounds: ResizeBounds = {
        left: 200,
        top: 150,
        width: 80,
        height: 40,
      };

      const { container, getByTestId } = render(
        <RndHarness
          initialBounds={initialBounds}
          scale={1}
          lockAspectRatio={false}
        />,
      );

      const outer = getByTestId('rnd-block');
      const resizable = outer.firstElementChild as HTMLElement;
      attachLayoutSizeGetters(resizable);

      const handle = getResizeHandle(container, direction);
      fireEvent.mouseDown(handle, { clientX: 250, clientY: 200, which: 1 });
      fireEvent(
        window,
        new MouseEvent('mousemove', {
          clientX: 250 + dx,
          clientY: 200 + dy,
          bubbles: true,
        }),
      );

      const preview = readInlineBounds(outer);
      const expectedAnchorX =
        anchorX === 'right'
          ? initialBounds.left + initialBounds.width
          : initialBounds.left;
      const expectedAnchorY =
        anchorY === 'bottom'
          ? initialBounds.top + initialBounds.height
          : initialBounds.top;

      expect(
        anchorX === 'right' ? preview.left + preview.width : preview.left,
      ).toBe(expectedAnchorX);
      expect(
        anchorY === 'bottom' ? preview.top + preview.height : preview.top,
      ).toBe(expectedAnchorY);

      fireEvent(
        window,
        new MouseEvent('mouseup', {
          clientX: 250 + dx,
          clientY: 200 + dy,
          bubbles: true,
        }),
      );

      const stopped = readInlineBounds(outer);
      expect(stopped).toEqual(preview);
    },
  );

  test('does not disable dragging when onResizeStart vetoes resize', () => {
    const onDragBegin = jest.fn();
    const onResizeStartProp = jest.fn(() => false);

    const { container, getByTestId } = render(
      <RndHarness
        initialBounds={{ left: 100, top: 100, width: 64, height: 64 }}
        scale={1}
        onDragBegin={onDragBegin}
        onResizeStartProp={onResizeStartProp}
      />,
    );

    const outer = getByTestId('rnd-block');
    const resizable = outer.firstElementChild as HTMLElement;
    attachLayoutSizeGetters(resizable);

    fireEvent.mouseDown(getResizeHandle(container, 'topLeft'), {
      clientX: 100,
      clientY: 100,
      which: 1,
    });

    fireEvent.dragStart(outer, { clientX: 120, clientY: 120 });
    expect(onDragBegin).toHaveBeenCalledTimes(1);
  });
});

describe('blockStates resize and move replay', () => {
  test('persists top-left resized bounds and preserves dimensions across subsequent move and reload replay', () => {
    const createAction = createCreateAction({
      type: 'image',
      payload: {
        id: 'img-1',
        left: 200,
        top: 150,
        width: 64,
        height: 64,
        block: {
          downloadUrl: 'media://image/abc',
          name: 'scene.png',
        },
      },
    });

    const resized = computeResizedBounds(
      { left: 200, top: 150, width: 64, height: 64 },
      'topLeft',
      { width: 24, height: 24 },
    );
    const resizeAction = createUpdateResize({
      payload: {
        id: 'img-1',
        ...resized,
      },
    });
    const moveAction = createUpdateMove({
      payload: {
        id: 'img-1',
        left: 120,
        top: 90,
      },
    });

    const actions = [createAction, resizeAction, moveAction];
    const finalState = actions.reduce(blockStatesReducer, initialState);
    const replayedState = actions.reduce(blockStatesReducer, initialState);

    expect(finalState).toEqual(replayedState);
    expect(finalState[0].payload).toMatchObject({
      id: 'img-1',
      left: 120,
      top: 90,
      width: 88,
      height: 88,
    });
  });
});

describe('Canvas image resize integration', () => {
  const theme = createMuiTheme();
  const originalScrollBy = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollBy',
  );

  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollBy', {
      configurable: true,
      value: jest.fn(),
    });
  });

  afterAll(() => {
    if (originalScrollBy) {
      Object.defineProperty(HTMLElement.prototype, 'scrollBy', originalScrollBy);
    } else {
      delete (HTMLElement.prototype as { scrollBy?: unknown }).scrollBy;
    }
  });

  afterEach(() => {
    act(() => {
      canvasStore.liftedStore.dispatch(ActionCreators.reset());
    });
  });

  test.each([
    { scale: 1, screenDragX: -24, screenDragY: -24, expectedDelta: 24 },
    { scale: 0.5, screenDragX: -12, screenDragY: -12, expectedDelta: 24 },
    { scale: 1.5, screenDragX: -36, screenDragY: -36, expectedDelta: 24 },
  ])(
    'Canvas saves direction-adjusted topLeft resize bounds at scale=$scale and re-enables drag after stop',
    ({ scale, screenDragX, screenDragY, expectedDelta }) => {
      const appStore = createStore(rootReducer);
      appStore.dispatch(
        createSetUser({
          ...initialUser,
          uid: 'user-1',
          displayName: 'Test Author',
          email: 'author@example.com',
        }),
      );

      const imageCreate = createCreateAction({
        type: 'image',
        payload: {
          id: 'img-1',
          left: 200,
          top: 150,
          width: 64,
          height: 64,
          block: {
            downloadUrl: 'https://example.com/scene.png',
            name: 'scene.png',
          },
        },
      });

      const zoomAction = createSetZoom({
        scale,
        clientX: 200,
        clientY: 150,
        x: -50,
        y: -30,
      });
      const actions = scale === 1 ? [imageCreate] : [imageCreate, zoomAction];

      const story: StoryWithId = {
        id: 'story-resize-1',
        name: 'Resize Story',
        authorId: 'user-1',
        isPublic: false,
        audioId: '',
        audioSrc: '',
        durations: actions.map(() => 0),
        actions,
      };

      appStore.dispatch(createAddStory(story));
      appStore.dispatch(createSetCurrentStoryId({ currentStoryId: story.id }));

      const history = createMemoryHistory({
        initialEntries: [`/canvas/${story.id}`],
      });

      const { getByAltText } = render(
        <Provider store={appStore}>
          <ThemeProvider theme={theme}>
            <DndProvider backend={HTML5Backend}>
              <Router history={history}>
                <Route path="/canvas/:storyId" component={Canvas} />
              </Router>
            </DndProvider>
          </ThemeProvider>
        </Provider>,
      );

      const img = getByAltText('scene.png');
      const resizable = img.parentElement as HTMLElement;
      const outer = resizable.parentElement as HTMLElement;
      attachLayoutSizeGetters(resizable);

      const topLeftHandle = getResizeHandle(outer, 'topLeft');
      fireEvent.mouseDown(topLeftHandle, {
        clientX: 300,
        clientY: 250,
        which: 1,
      });
      fireEvent(
        window,
        new MouseEvent('mousemove', {
          clientX: 300 + screenDragX,
          clientY: 250 + screenDragY,
          bubbles: true,
        }),
      );

      expect(readInlineBounds(outer)).toEqual({
        left: 200 - expectedDelta,
        top: 150 - expectedDelta,
        width: 64 + expectedDelta,
        height: 64 + expectedDelta,
      });

      fireEvent(
        window,
        new MouseEvent('mouseup', {
          clientX: 300 + screenDragX,
          clientY: 250 + screenDragY,
          bubbles: true,
        }),
      );

      const expectedBounds = {
        left: 200 - expectedDelta,
        top: 150 - expectedDelta,
        width: 64 + expectedDelta,
        height: 64 + expectedDelta,
      };

      expect(readInlineBounds(outer)).toEqual(expectedBounds);
      expect(selectBlockStates(canvasStore.getState())[0].payload).toMatchObject(
        expectedBounds,
      );

      // Dragging immediately after resize is not prevented by react-dnd.
      const dragEvent = new Event('dragstart', {
        bubbles: true,
        cancelable: true,
      });
      outer.dispatchEvent(dragEvent);
      expect(dragEvent.defaultPrevented).toBe(false);
    },
  );

  test('Canvas ignores panzoom mousedown on canvas blocks while still panning empty canvas', () => {
    const appStore = createStore(rootReducer);
    appStore.dispatch(
      createSetUser({
        ...initialUser,
        uid: 'user-1',
        displayName: 'Test Author',
        email: 'author@example.com',
      }),
    );

    const imageCreate = createCreateAction({
      type: 'image',
      payload: {
        id: 'img-1',
        left: 200,
        top: 150,
        width: 64,
        height: 64,
        block: {
          downloadUrl: 'https://example.com/scene.png',
          name: 'scene.png',
        },
      },
    });

    const story: StoryWithId = {
      id: 'story-pan-guard-1',
      name: 'Pan Guard Story',
      authorId: 'user-1',
      isPublic: false,
      audioId: '',
      audioSrc: '',
      durations: [0],
      actions: [imageCreate],
    };

    appStore.dispatch(createAddStory(story));
    appStore.dispatch(createSetCurrentStoryId({ currentStoryId: story.id }));

    const history = createMemoryHistory({
      initialEntries: [`/canvas/${story.id}`],
    });

    const { container, getByAltText } = render(
      <Provider store={appStore}>
        <ThemeProvider theme={theme}>
          <DndProvider backend={HTML5Backend}>
            <Router history={history}>
              <Route path="/canvas/:storyId" component={Canvas} />
            </Router>
          </DndProvider>
        </ThemeProvider>
      </Provider>,
    );

    const img = getByAltText('scene.png');
    const panzoomInstance = (window as unknown as {
      panzoom: { getTransform: () => { x: number; y: number; scale: number } };
    }).panzoom;

    // Pointer drag starting on the block must not pan the canvas.
    fireEvent.mouseDown(img, { clientX: 230, clientY: 180, button: 0 });
    fireEvent(
      document,
      new MouseEvent('mousemove', {
        clientX: 235,
        clientY: 244,
        bubbles: true,
      }),
    );
    fireEvent(document, new MouseEvent('mouseup', { bubbles: true }));

    expect(panzoomInstance.getTransform()).toEqual({ x: 0, y: 0, scale: 1 });
    expect(selectTransform(canvasStore.getState())).toMatchObject({
      x: 0,
      y: 0,
      scale: 1,
    });

    // Pointer drag on empty canvas background still pans normally.
    const canvasSurface = container.querySelector(
      '.canvas-wrapper > div',
    ) as HTMLElement;
    fireEvent.mouseDown(canvasSurface, { clientX: 100, clientY: 100, button: 0 });
    fireEvent(
      document,
      new MouseEvent('mousemove', {
        clientX: 140,
        clientY: 125,
        bubbles: true,
      }),
    );
    fireEvent(document, new MouseEvent('mouseup', { bubbles: true }));

    expect(panzoomInstance.getTransform()).toEqual({ x: 40, y: 25, scale: 1 });
    expect(selectTransform(canvasStore.getState())).toMatchObject({
      x: 40,
      y: 25,
      scale: 1,
    });

    // RightDrawer stays pinned inside .canvas-wrapper without vertical overflow.
    const rightDrawerPaper = container.querySelector('.right-drawer')
      ?.parentElement as HTMLElement;
    expect(rightDrawerPaper.style.top).toBe('0px');
    expect(rightDrawerPaper.style.height).toBe('100%');
    expect(rightDrawerPaper.style.overflow).toBe('hidden');
  });

  test('hovering a text block editor disables dragging only that text block, not image blocks', () => {
    const appStore = createStore(rootReducer);
    appStore.dispatch(
      createSetUser({
        ...initialUser,
        uid: 'user-1',
        displayName: 'Test Author',
        email: 'author@example.com',
      }),
    );

    const textCreate = createCreateAction({
      type: 'text',
      payload: {
        id: 'txt-1',
        left: 350,
        top: 220,
        width: 0,
        height: 0,
        block: {
          editorState: convertToRaw(
            ContentState.createFromText('Hover target'),
          ),
        },
      },
    });
    const imageCreate = createCreateAction({
      type: 'image',
      payload: {
        id: 'img-1',
        left: 150,
        top: 120,
        width: 64,
        height: 64,
        block: {
          downloadUrl: 'https://example.com/scene.png',
          name: 'scene.png',
        },
      },
    });

    const story: StoryWithId = {
      id: 'story-hover-drag-1',
      name: 'Hover Drag Story',
      authorId: 'user-1',
      isPublic: false,
      audioId: '',
      audioSrc: '',
      durations: [0, 0],
      actions: [textCreate, imageCreate],
    };

    appStore.dispatch(createAddStory(story));
    appStore.dispatch(createSetCurrentStoryId({ currentStoryId: story.id }));

    const history = createMemoryHistory({
      initialEntries: [`/canvas/${story.id}`],
    });

    const { container, getByAltText } = render(
      <Provider store={appStore}>
        <ThemeProvider theme={theme}>
          <DndProvider backend={HTML5Backend}>
            <Router history={history}>
              <Route path="/canvas/:storyId" component={Canvas} />
            </Router>
          </DndProvider>
        </ThemeProvider>
      </Provider>,
    );

    const editorNode = container.querySelector(
      '.canvas-wrapper [contenteditable=true]',
    ) as HTMLElement;
    const textBlock = editorNode.closest('[data-canvas-block="true"]') as HTMLElement;
    const imageBlock = getByAltText('scene.png').closest(
      '[data-canvas-block="true"]',
    ) as HTMLElement;

    fireEvent.mouseEnter(editorNode);

    const textDrag = new Event('dragstart', { bubbles: true, cancelable: true });
    textBlock.dispatchEvent(textDrag);
    expect(textDrag.defaultPrevented).toBe(true);

    const imageDrag = new Event('dragstart', { bubbles: true, cancelable: true });
    imageBlock.dispatchEvent(imageDrag);
    expect(imageDrag.defaultPrevented).toBe(false);
  });
});
