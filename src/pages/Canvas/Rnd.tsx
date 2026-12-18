/* eslint-disable indent */

import rndDragPreview from 'assets/img/rnd-drag-preview.png';
import { SimpleAction } from 'models';
import { Resizable, ResizeDirection, ResizableProps } from 're-resizable';
import React from 'react';
import { DragPreviewImage, DragSourceHookSpec, useDrag } from 'react-dnd-cjs';
import { computeResizedBounds, ResizeDelta } from './resize';
import { UpdateAction } from './store';

export type DragSourceSpec = DragSourceHookSpec<
  SimpleAction,
  UpdateAction,
  void
>;

const initialClientCoords: Pick<React.MouseEvent, 'clientX' | 'clientY'> = {
  clientX: 0,
  clientY: 0,
};

const initialDeltaSize: ResizeDelta = {
  width: 0,
  height: 0,
};

interface ResizeState {
  isResizing: boolean;
  direction: ResizeDirection | null;
  delta: ResizeDelta;
}

const initialResizeState: ResizeState = {
  isResizing: false,
  direction: null,
  delta: initialDeltaSize,
};

const resizeDisabler: ResizableProps['enable'] = {
  left: false,
  right: false,
  top: false,
  bottom: false,
  topLeft: false,
  topRight: false,
  bottomLeft: false,
  bottomRight: false,
};

export interface RndProps
  extends Omit<
      React.HTMLProps<HTMLDivElement>,
      'onDragStart' | 'onDrag' | 'onDragEnd'
    >,
    Pick<DragSourceSpec, 'begin' | 'end' | 'canDrag'>,
    Required<
      Pick<ResizableProps, 'onResizeStart' | 'onResizeStop' | 'lockAspectRatio'>
    > {
  style: React.CSSProperties & {
    left: number;
    top: number;
    width?: number;
    height?: number;
  };
  scale: number;
  enableResizing: boolean;
}

const Rnd: React.FC<RndProps> = ({
  scale,
  onResizeStart,
  onResizeStop,
  lockAspectRatio,
  enableResizing,
  begin,
  end,
  canDrag,
  style: { width, height, ...style },
  children,
  ...props
}) => {
  const [resizeState, setResizeState] = React.useState<ResizeState>(
    initialResizeState,
  );

  const [, dragRef, previewRef] = useDrag<SimpleAction, UpdateAction, void>({
    item: {
      type: 'updateMove',
    },
    begin,
    end: (item, monitor) => {
      setStartClientCoords(initialClientCoords);
      setDeltaClientCoords(initialClientCoords);

      if (end) {
        end(item, monitor);
      }
    },
    canDrag: canDrag && !resizeState.isResizing,
  });

  const [startClientCoords, setStartClientCoords] = React.useState(
    initialClientCoords,
  );
  const [deltaClientCoords, setDeltaClientCoords] = React.useState(
    initialClientCoords,
  );

  const widthWithDefault = width || 0;
  const heightWithDefault = height || 0;
  const resizedBounds = computeResizedBounds(
    {
      left: style.left,
      top: style.top,
      width: widthWithDefault,
      height: heightWithDefault,
    },
    resizeState.direction,
    resizeState.delta,
  );

  const left = resizedBounds.left + deltaClientCoords.clientX / scale;
  const top = resizedBounds.top + deltaClientCoords.clientY / scale;

  return (
    <>
      <DragPreviewImage connect={previewRef} src={rndDragPreview} />
      <div
        ref={dragRef}
        data-canvas-block="true"
        {...props}
        style={{
          ...style,
          top,
          left,
          ...(width && height
            ? { width: resizedBounds.width, height: resizedBounds.height }
            : {}),
        }}
        onDragStart={({ clientX, clientY }) => {
          if (resizeState.isResizing) {
            return;
          }

          setStartClientCoords({
            clientX,
            clientY,
          });
        }}
        onDrag={({ clientX, clientY }) => {
          if (resizeState.isResizing) {
            return;
          }

          setDeltaClientCoords({
            clientX: clientX - startClientCoords.clientX,
            clientY: clientY - startClientCoords.clientY,
          });
        }}
        onDragEnd={() => {
          setStartClientCoords(initialClientCoords);
          setDeltaClientCoords(initialClientCoords);
        }}
      >
        <Resizable
          scale={scale}
          size={
            width && height
              ? {
                  height,
                  width,
                }
              : undefined
          }
          onResizeStart={(e, dir, elementRef) => {
            const shouldStart = onResizeStart(e, dir, elementRef);

            if (shouldStart === false) {
              return false;
            }

            setResizeState({
              isResizing: true,
              direction: dir,
              delta: initialDeltaSize,
            });

            return shouldStart;
          }}
          onResize={(_e, dir, _elementRef, delta) => {
            setResizeState({
              isResizing: true,
              direction: dir,
              delta,
            });
          }}
          onResizeStop={(...args) => {
            setResizeState(initialResizeState);

            onResizeStop(...args);
          }}
          lockAspectRatio={lockAspectRatio}
          enable={enableResizing ? undefined : resizeDisabler}
        >
          {children}
        </Resizable>
      </div>
    </>
  );
};

export default Rnd;
