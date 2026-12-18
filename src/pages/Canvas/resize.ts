import { ResizeDirection } from 're-resizable';

export interface ResizeBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ResizeDelta {
  width: number;
  height: number;
}

const leftEdgeDirections: ReadonlyArray<ResizeDirection> = [
  'left',
  'topLeft',
  'bottomLeft',
];

const topEdgeDirections: ReadonlyArray<ResizeDirection> = [
  'top',
  'topLeft',
  'topRight',
];

export const shiftsLeftEdge = (direction: ResizeDirection | null): boolean =>
  direction !== null && leftEdgeDirections.includes(direction);

export const shiftsTopEdge = (direction: ResizeDirection | null): boolean =>
  direction !== null && topEdgeDirections.includes(direction);

export const computeResizedBounds = (
  bounds: ResizeBounds,
  direction: ResizeDirection | null,
  delta: ResizeDelta,
): ResizeBounds => {
  const width = Math.max(0, bounds.width + delta.width);
  const height = Math.max(0, bounds.height + delta.height);
  const appliedDeltaWidth = width - bounds.width;
  const appliedDeltaHeight = height - bounds.height;

  return {
    left: shiftsLeftEdge(direction)
      ? bounds.left - appliedDeltaWidth
      : bounds.left,
    top: shiftsTopEdge(direction) ? bounds.top - appliedDeltaHeight : bounds.top,
    width,
    height,
  };
};
