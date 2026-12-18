/* eslint-disable indent */

import {
  Badge,
  Box,
  Card,
  Divider,
  List,
  ListItem,
  ListItemIcon,
  Popover,
  useTheme,
} from '@material-ui/core';
import {
  AddCircle,
  ArrowDropDown,
  Audiotrack,
  CropSquare,
  Delete,
  DeleteForever,
  DeleteOutlined,
  DeleteSweep,
  Edit,
  Fullscreen,
  Image,
  LibraryMusic,
  PanTool,
  Pause,
  PhotoSizeSelectLarge,
  PlayArrow,
  ShortText,
  Stop,
  SvgIconComponent,
  Title,
  Transform,
  Visibility,
  VisibilityOff,
  ZoomIn,
} from '@material-ui/icons';
import { Context } from 'App';
import color from 'color';
import { Button, Progress, progressHeight, Tooltip } from 'components';
import { capitalize, startCase } from 'lodash';
import { workspaceClassName } from 'models';
import { listItemProps } from 'props';
import { equals, findLastIndex, init, insert, last, nth, update } from 'ramda';
import React from 'react';
import GridLayout from 'react-grid-layout';
import 'react-grid-layout/css/styles.css';
import { connect, Provider } from 'react-redux';
import { analytics } from 'services';
import { createListItemIconStyle, listItemStyle } from 'styles';
import { Tuple } from 'ts-toolbelt';
import { draggables, removeNils } from 'utils';
import ActionCardForm from './ActionCardForm';
import {
  CanvasContext,
  initialElapsedTime,
  initialHoveredBlockId,
} from './CanvasContext';
import {
  audioPositionMsForCursor,
  sumPrecedingDurationMs,
} from './audioSync';
import {
  canStopPlayback,
  computePausedElapsedMs,
  getNormalizedElapsedMs,
  isPlaybackStopped,
  planPlaybackStep,
  selectPlaybackCursor,
} from './playback';
import {
  Action,
  CudAction,
  cudActionType,
  Position,
  store,
  Zoom,
  ZoomAndPosition,
} from './store';
import {
  ActionCreators,
  ActionWithId,
  formatCoordinate,
  formatPosition,
  formatUpTo2Decimals,
  isAudioAction,
  isCreateAction,
  isCudAction,
  isCudActionById,
  isDeleteAction,
  isTransformAction,
  isUpdateAction,
  MonitorProps,
} from './utils';

type Draggables = typeof draggables;

export const editableBlockTypes = ['audio', 'canvas'] as const;
export type EditableBlockTypes = typeof editableBlockTypes;
export const actionBlockTypes = [
  ...draggables,
  ...editableBlockTypes,
] as Tuple.Concat<Draggables, EditableBlockTypes>;
export type ActionBlockType = typeof actionBlockTypes[number];
export type ActionBlock = {
  type: ActionBlockType;
  Icon: SvgIconComponent;
};
export const miniDrawerWidth = 55;

const setRef = <T extends unknown>(ref: React.MutableRefObject<T>, value: T) => {
  ref.current = value; // eslint-disable-line
};

const initialHoveredCardId: number = -1;

const fullCardWidth = 300;
const cardWidth = fullCardWidth - 2 * 10;

const actionTypeBackgroundColorMap: Record<
  Action['type'],
  React.CSSProperties['background']
> = {
  create: 'green',
  delete: 'red',
  'update/move': 'yellow',
  'update/resize': 'pink',
  'update/editText': 'purple',
  'update/renameImage': 'orange',
  'transform/scale/set': 'blue',
  'transform/zoom/set': 'blue',
  'transform/position/set': 'gray',
  'transform/set': 'brown',
  'audio/set': 'black',
};

const actionTypeIcon: Record<Action['type'], React.ReactElement> = {
  create: <AddCircle />,
  delete: <DeleteOutlined />,
  'update/move': <PanTool />,
  'update/resize': <PhotoSizeSelectLarge />,
  'update/editText': <Edit />,
  'update/renameImage': <ShortText />,
  'transform/scale/set': <ZoomIn />,
  'transform/zoom/set': <ZoomIn />,
  'transform/position/set': <PanTool />,
  'transform/set': <Transform />,
  'audio/set': <LibraryMusic />,
};

const StoryMonitor = ({
  dispatch,
  actionsById,
  stagedActionIds,
  currentStateIndex,
  computedStates,
  skippedActionIds,
}: MonitorProps) => {
  const { setDeleteAll } = React.useContext(Context);

  const {
    isAuthor,
    currentStoryId,
    currentStory,
    setStoryMonitorState,
    hoveredBlockId,
    setHoveredBlockId,
    isPlaying,
    setIsPlaying,
    elapsedTime,
    setElapsedTime,
    setTotalElapsedTime,
    durations,
    setDurations,
    getBlockType,
  } = React.useContext(CanvasContext);

  const [reset, setReset] = React.useState(false);

  const playTimeoutRef = React.useRef<NodeJS.Timeout | null>(null);
  const timeoutStartRef = React.useRef<number | null>(null);
  const runningStepRef = React.useRef<{
    storyId: string;
    stateIndex: number;
    startedAt: number;
    baseElapsed: number;
  } | null>(null);
  const advancedTargetRef = React.useRef<{
    storyId: string;
    actionId: number;
  } | null>(null);
  const timerTokenRef = React.useRef(0);
  const hasCompletedRunRef = React.useRef(false);
  const activeStoryIdRef = React.useRef(currentStoryId);
  const elapsedTimeRef = React.useRef(elapsedTime);
  setRef(elapsedTimeRef, elapsedTime);

  const clearPendingTimer = React.useCallback(() => {
    setRef(timerTokenRef, timerTokenRef.current + 1);
    if (playTimeoutRef.current !== null) {
      clearTimeout(playTimeoutRef.current);
      setRef(playTimeoutRef, null);
    }
    setRef(timeoutStartRef, null);
  }, []);

  const cancelPlayback = React.useCallback(() => {
    clearPendingTimer();
    setRef(runningStepRef, null);
    setRef(advancedTargetRef, null);
    setRef(hasCompletedRunRef, false);
    setIsPlaying(false);
    setRef(elapsedTimeRef, initialElapsedTime);
    setElapsedTime(initialElapsedTime);
    setTotalElapsedTime(initialElapsedTime);
  }, [clearPendingTimer, setElapsedTime, setIsPlaying, setTotalElapsedTime]);

  const cancelPlaybackRef = React.useRef(cancelPlayback);
  setRef(cancelPlaybackRef, cancelPlayback);

  React.useEffect(() => {
    setDeleteAll(() => {
      cancelPlaybackRef.current();
      dispatch(ActionCreators.reset());
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const stagedActions = stagedActionIds.map((id) => ({
    ...actionsById[id],
    id,
  }));

  const editableActions = stagedActions.slice(1);
  const areThereNoEditableActions = !editableActions.length;
  const playbackSelection = selectPlaybackCursor({
    stagedActionIds,
    skippedActionIds,
    durations,
    currentStateIndex,
  });
  const {
    currentActionId,
    currentDurationMs,
    isInitialPosition,
    isCurrentActionActive,
    nextActiveActionId,
    lastActiveActionId,
    canPlay,
  } = playbackSelection;
  const nextActionId = nth(currentStateIndex + 1, stagedActionIds);
  const nextAction = nextActionId && actionsById[nextActionId];
  const lastEditableAction = last(editableActions);
  const lastEditableActionId = lastEditableAction ? lastEditableAction.id : -1;

  const [lastJumpedToActionId, setLastJumpedToActionId] = React.useState(
    lastActiveActionId,
  );

  React.useEffect(() => {
    if (
      currentStory &&
      currentStory.actions.length &&
      lastJumpedToActionId === -1
    ) {
      setLastJumpedToActionId(lastActiveActionId);
    }
  }, [lastJumpedToActionId, currentStory, lastActiveActionId]);

  React.useEffect(() => {
    setStoryMonitorState({
      actions: editableActions
        .map(({ action }) => action)
        .map(({ meta, ...action }) => action)
        .map(removeNils) as Action[],
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stagedActionIds]);

  const [hoveredCardId, setHoveredCardId] = React.useState(
    initialHoveredCardId,
  );
  const hoveredAction = actionsById[hoveredCardId];

  const hoveredActionId =
    hoveredAction && isCudAction(hoveredAction.action)
      ? hoveredAction.action.payload.payload.id
      : '';

  const timelineRef = React.useRef<HTMLDivElement | null>(null);

  const scrollByOneCard = () => {
    if (timelineRef.current) {
      timelineRef.current.scrollBy({
        left: fullCardWidth,
        behavior: 'smooth',
      });
    }
  };

  const theme = useTheme();

  const [actionsCount, setActionsCount] = React.useState(
    editableActions.length,
  );

  const canStop = canStopPlayback(isPlaying, elapsedTime);
  const isStorySwitching = currentStoryId !== activeStoryIdRef.current;
  const isResettingPlayback =
    isStorySwitching || (reset && Boolean(currentStory));

  React.useEffect(() => {
    if (!isPlaying) {
      clearPendingTimer();
      setRef(runningStepRef, null);
      setRef(advancedTargetRef, null);
      setRef(hasCompletedRunRef, false);
      return undefined;
    }

    const nowMs = Date.now();
    const runningStep = runningStepRef.current;
    const sameRunningStep =
      runningStep !== null &&
      runningStep.storyId === currentStoryId &&
      runningStep.stateIndex === currentStateIndex;
    const effectiveElapsed = sameRunningStep
      ? computePausedElapsedMs(
          runningStep!.baseElapsed,
          runningStep!.startedAt,
          nowMs,
          currentDurationMs,
        )
      : elapsedTimeRef.current;
    const hasAdvanced =
      advancedTargetRef.current !== null &&
      advancedTargetRef.current.storyId === currentStoryId &&
      advancedTargetRef.current.actionId === currentActionId;

    const plan = planPlaybackStep({
      isPlaying,
      selection: {
        isInitialPosition,
        isCurrentActionActive,
        nextActiveActionId,
        lastActiveActionId,
        currentDurationMs,
      },
      elapsedTime: effectiveElapsed,
      isResetting: isResettingPlayback,
      hasAdvanced,
    });

    if (plan.type === 'schedule') {
      setRef(hasCompletedRunRef, false);
      setRef(advancedTargetRef, null);
      clearPendingTimer();
      const token = timerTokenRef.current;
      const baseElapsed = sameRunningStep
        ? effectiveElapsed
        : getNormalizedElapsedMs(elapsedTimeRef.current);

      const timeout = setTimeout(() => {
        if (timerTokenRef.current !== token) {
          return;
        }

        setRef(playTimeoutRef, null);
        setRef(timeoutStartRef, null);
        setRef(runningStepRef, null);
        setRef(advancedTargetRef, {
          storyId: currentStoryId,
          actionId: plan.nextActiveActionId,
        });

        if (elapsedTimeRef.current !== initialElapsedTime) {
          setRef(elapsedTimeRef, initialElapsedTime);
          setElapsedTime(initialElapsedTime);
        }

        dispatch(ActionCreators.jumpToAction(plan.nextActiveActionId));
        scrollByOneCard();
      }, plan.delayMs);

      setRef(timeoutStartRef, nowMs);
      setRef(runningStepRef, {
        storyId: currentStoryId,
        stateIndex: currentStateIndex,
        startedAt: nowMs,
        baseElapsed,
      });
      setRef(playTimeoutRef, timeout);

      return clearPendingTimer;
    }

    clearPendingTimer();
    setRef(runningStepRef, null);
    setRef(advancedTargetRef, null);

    if (plan.type === 'complete') {
      if (!hasCompletedRunRef.current) {
        setRef(hasCompletedRunRef, true);
        setIsPlaying(false);
        setRef(elapsedTimeRef, initialElapsedTime);
        setElapsedTime(initialElapsedTime);
        setTotalElapsedTime(initialElapsedTime);
        setLastJumpedToActionId(plan.lastActiveActionId);
        analytics.logEvent({ type: 'completeStory' });
      }
      return undefined;
    }

    if (plan.type === 'stop') {
      setIsPlaying(false);
      setRef(elapsedTimeRef, initialElapsedTime);
      setElapsedTime(initialElapsedTime);
      setTotalElapsedTime(initialElapsedTime);
    }

    return undefined;
  }, [
    clearPendingTimer,
    currentActionId,
    currentDurationMs,
    currentStateIndex,
    currentStoryId,
    dispatch,
    isCurrentActionActive,
    isInitialPosition,
    isPlaying,
    isResettingPlayback,
    lastActiveActionId,
    nextActiveActionId,
    setElapsedTime,
    setIsPlaying,
    setTotalElapsedTime,
  ]);

  React.useEffect(() => {
    if (!reset) {
      const lastStateIndex = computedStates.length - 1;

      if (actionsCount < editableActions.length) {
        setActionsCount(actionsCount + 1);

        setLastJumpedToActionId(lastEditableActionId);

        scrollByOneCard();

        const isCursorAtLastAction = currentStateIndex < lastStateIndex;

        if (isCursorAtLastAction) {
          const lastUpdateActionIndex: number | undefined = (() => {
            if (lastEditableAction) {
              const lastBlockAction = lastEditableAction.action;

              return isDeleteAction(lastBlockAction)
                ? findLastIndex(
                    ({ action }) =>
                      isCudAction(action) &&
                      action.payload.payload.id ===
                        lastBlockAction.payload.payload.id &&
                      isUpdateAction(action),

                    editableActions,
                  )
                : undefined;
            } else {
              return undefined;
            }
          })();
          const beforeLastUpdateAction =
            lastUpdateActionIndex &&
            nth(lastUpdateActionIndex + 1, editableActions);

          if (beforeLastUpdateAction) {
            dispatch(
              ActionCreators.reorderAction(
                lastEditableActionId,
                beforeLastUpdateAction.id,
              ),
            );

            if (timelineRef.current) {
              timelineRef.current.scrollBy({
                left:
                  (lastUpdateActionIndex! - currentStateIndex + 1) *
                  fullCardWidth,
                behavior: 'smooth',
              });
            }
          } else if (nextActionId) {
            dispatch(
              ActionCreators.reorderAction(lastEditableActionId, nextActionId),
            );
          }
          dispatch(ActionCreators.jumpToAction(lastEditableActionId));
        }
        if (
          lastEditableAction &&
          (!lastEditableAction.action.meta ||
            !lastEditableAction.action.meta.updated)
        ) {
          if (isCursorAtLastAction) {
            setDurations(insert(currentStateIndex, 1000, durations));
          } else {
            const nextToLastEditableAction = last(init(editableActions));
            setDurations(
              durations
                .slice(0, -1)
                .concat(
                  lastEditableAction && nextToLastEditableAction
                    ? lastEditableAction.timestamp -
                        nextToLastEditableAction.timestamp
                    : [],
                )
                .concat(0),
            );
          }
        }
      }
      if (actionsCount > editableActions.length) {
        setActionsCount(actionsCount - 1);

        setDurations(update(durations.length - 1, 0, durations));
      }
    }
  }, [
    reset,
    dispatch,
    actionsCount,
    currentStateIndex,
    computedStates,
    editableActions,
    lastEditableActionId,
    lastEditableAction,
    nextActionId,
    durations,
    stagedActionIds,
    setLastJumpedToActionId,
    setDurations,
  ]);

  const toggleActions = (actionIds: typeof stagedActionIds) => {
    actionIds
      .slice()
      .reverse()
      .forEach((actionId) => {
        dispatch(ActionCreators.toggleAction(actionId));
      });
  };
  const deleteAction = (
    id: Parameters<typeof ActionCreators.toggleAction>[0],
  ) => {
    const otherSkippedActionIds = skippedActionIds.filter(
      (skippedActionId) => skippedActionId !== id,
    );
    toggleActions(otherSkippedActionIds);
    if (!skippedActionIds.includes(id)) {
      dispatch(ActionCreators.toggleAction(id));
    }
    dispatch(ActionCreators.sweep());
    toggleActions(otherSkippedActionIds);
  };
  const deleteActionAndDuration = (id: ActionWithId['id']) => {
    setDurations(
      durations.filter((_, i) => i !== stagedActionIds.indexOf(id) - 1),
    );

    deleteAction(id);
  };
  const deleteActions = (actionsToDelete: typeof stagedActionIds) => {
    const indexesToDelete = actionsToDelete.map(
      (id) => stagedActionIds.indexOf(id) - 1,
    );
    setDurations(durations.filter((_, i) => !indexesToDelete.includes(i)));

    const otherSkippedActionIds = skippedActionIds.filter(
      (skippedAction) => !actionsToDelete.includes(skippedAction),
    );
    toggleActions(otherSkippedActionIds);

    const activeActionIdsToDelete = actionsToDelete.filter(
      (actionIdToDelete) => !skippedActionIds.includes(actionIdToDelete),
    );
    toggleActions(activeActionIdsToDelete);
    dispatch(ActionCreators.sweep());

    toggleActions(otherSkippedActionIds);
  };

  const [deleteHovered, setDeleteHovered] = React.useState(false);
  const [deletePopoverOpen, setDeletePopoverOpen] = React.useState(false);
  const deleteRef = React.useRef<HTMLDivElement | null>(null);

  const deleteAll = () => {
    setDeletePopoverOpen(false);

    cancelPlayback();

    dispatch(ActionCreators.reset());

    setLastJumpedToActionId(-1);

    setTotalElapsedTime(initialElapsedTime);
  };

  React.useEffect(() => {
    if (currentStoryId !== activeStoryIdRef.current) {
      cancelPlaybackRef.current();
    }
    if (!currentStoryId) {
      setRef(activeStoryIdRef, '');
    }
    setReset(true);
  }, [currentStoryId]);

  React.useEffect(() => {
    if (reset && currentStory) {
      deleteAll();

      currentStory.actions.forEach((action) => {
        store.dispatch(action);
      });
      setDurations(currentStory.durations);

      setActionsCount(currentStory.actions.length);

      setRef(activeStoryIdRef, currentStoryId);
      setReset(false);
    }
  }, [reset, currentStory, isAuthor]); // eslint-disable-line react-hooks/exhaustive-deps

  const listItemIconStyle = createListItemIconStyle(theme);

  const toggleAction = (isActive: boolean) => (
    isCurrentCursor: boolean,
  ) => (precedingAction?: ActionWithId) => (id: ActionWithId['id']) => {
    dispatch(ActionCreators.toggleAction(id));

    if (isActive && isCurrentCursor) {
      setRef(runningStepRef, null);
      setRef(advancedTargetRef, null);
      setRef(elapsedTimeRef, initialElapsedTime);
      setElapsedTime(initialElapsedTime);

      const destinationId = precedingAction ? precedingAction.id : 0;

      if (precedingAction) {
        setLastJumpedToActionId(precedingAction.id);

        dispatch(ActionCreators.jumpToAction(precedingAction.id));
      } else {
        dispatch(ActionCreators.jumpToAction(0));
      }

      const skippedAfter = skippedActionIds.includes(id)
        ? skippedActionIds
        : skippedActionIds.concat(id);

      setTotalElapsedTime(
        audioPositionMsForCursor({
          stagedActionIds,
          skippedActionIds: skippedAfter,
          durations,
          currentStateIndex: stagedActionIds.indexOf(destinationId),
          isPlaying,
        }),
      );
    }
  };

  // const nextSkippedActionId = stagedActionIds
  //   .slice(currentStateIndex)
  //   .find(id => skippedActionIds.includes(id));

  return (
    <Box display="flex" height="100%">
      <List
        className={workspaceClassName.storyControls}
        style={{ width: miniDrawerWidth }}
      >
        {isPlaying ? (
          <ListItem
            aria-label="Pause story"
            button
            onClick={() => {
              const runningStep = runningStepRef.current;
              const matchesRunningStep =
                runningStep !== null &&
                runningStep.storyId === currentStoryId &&
                runningStep.stateIndex === currentStateIndex;
              const nextElapsed = computePausedElapsedMs(
                matchesRunningStep ? runningStep!.baseElapsed : elapsedTime,
                matchesRunningStep
                  ? runningStep!.startedAt
                  : timeoutStartRef.current,
                Date.now(),
                currentDurationMs,
              );

              clearPendingTimer();
              setRef(runningStepRef, null);
              setRef(advancedTargetRef, null);
              setRef(elapsedTimeRef, nextElapsed);
              setElapsedTime(nextElapsed);
              setIsPlaying(false);

              analytics.logEvent({ type: 'pause' });
            }}
          >
            <ListItemIcon>
              <Pause />
            </ListItemIcon>
          </ListItem>
        ) : (
          <Tooltip
            placement="top"
            title={
              !canPlay
                ? // * TODO add link to docs
                  'There has to be at least one active action following the current'
                : ''
            }
          >
            <ListItem
              aria-label="Play story"
              button
              disabled={!canPlay}
              onClick={() => {
                if (!canPlay) {
                  return;
                }

                setRef(hasCompletedRunRef, false);
                setRef(advancedTargetRef, null);
                setIsPlaying(true);

                analytics.logEvent({ type: 'play' });
              }}
            >
              <ListItemIcon>
                <PlayArrow />
              </ListItemIcon>
            </ListItem>
          </Tooltip>
        )}
        <ListItem
          aria-label="Stop story"
          button
          disabled={!canStop}
          onClick={() => {
            if (!canStop) {
              return;
            }

            cancelPlayback();

            analytics.logEvent({ type: 'stop' });
          }}
        >
          <ListItemIcon>
            <Stop />
          </ListItemIcon>
        </ListItem>
        {isAuthor && (
          <>
            {/* <ListItem
              button
              disabled={!currentActionId || !isCurrentActionIdActive}
              onClick={() => {
                toggleAction(isCurrentActionIdActive)(
                  lastJumpedToActionId === currentActionId,
                )(previousAction)(currentActionId);
              }}
            >
              <ListItemIcon>
                <Undo />
              </ListItemIcon>
            </ListItem>
            <ListItem
              button
              disabled={!nextSkippedActionId}
              onClick={() => {
                if (nextSkippedActionId) {
                  dispatch(ActionCreators.toggleAction(nextSkippedActionId));

                  dispatch(ActionCreators.jumpToAction(nextSkippedActionId));

                  setLastJumpedToActionId(nextSkippedActionId);
                }
              }}
            >
              <ListItemIcon>
                <Redo />
              </ListItemIcon>
            </ListItem> */}
            <ListItem
              button
              disabled={!skippedActionIds.length}
              onClick={() => {
                dispatch(ActionCreators.sweep());
              }}
            >
              <ListItemIcon>
                <DeleteSweep />
              </ListItemIcon>
            </ListItem>
            <ListItem
              ref={deleteRef}
              button
              disabled={areThereNoEditableActions}
              onClick={() => {
                setDeletePopoverOpen(true);
              }}
            >
              <Tooltip title="Delete all actions">
                <ListItemIcon>
                  <Badge badgeContent={actionsCount} showZero>
                    <DeleteForever color="secondary" />
                  </Badge>
                </ListItemIcon>
              </Tooltip>
            </ListItem>
          </>
        )}
        <Popover
          open={deletePopoverOpen}
          onClose={() => {
            setDeletePopoverOpen(false);
          }}
          anchorEl={deleteRef.current}
        >
          <Button
            onClick={() => {
              deleteAll();

              setLastJumpedToActionId(-1);
              setDurations([]);
            }}
            variant="contained"
            color="secondary"
          >
            Delete All
          </Button>
        </Popover>
      </List>
      <Divider orientation="vertical" />
      <div
        ref={timelineRef}
        className={workspaceClassName.actionsTimeline}
        style={{
          width: '100%',
          height: '100%',
          overflowX: 'auto',
        }}
      >
        <GridLayout
          isDraggable={isAuthor}
          style={{ height: '100%' }}
          isResizable={false}
          width={10 + (cardWidth + 10) * editableActions.length}
          rowHeight={cardWidth}
          layout={editableActions.map(({ id }, i) => ({
            i: id.toString(),
            y: 0,
            x: i,
            w: 1,
            h: 1,
          }))}
          cols={editableActions.length}
          maxRows={1}
          compactType="horizontal"
          onDragStop={(_layout, _oldItem, newItem) => {
            const beforeAction = nth(newItem.x, editableActions);
            const droppedActionId = Number(newItem.i);
            const droppedAction = actionsById[droppedActionId];

            const canReorder: boolean = (() => {
              if (isCudAction(droppedAction.action)) {
                const blockId = droppedAction.action.payload.payload.id;
                const blockActions = insert(
                  newItem.x,
                  droppedAction,
                  editableActions.filter(({ id }) => id !== droppedActionId),
                )
                  .map(({ action }) => action)
                  .filter(isCudAction)
                  .filter(({ payload }) => payload.payload.id === blockId);
                const createActionIndex = blockActions.findIndex(
                  isCreateAction,
                );
                const deleteActionIndex = blockActions.findIndex(
                  isDeleteAction,
                );
                const deleteIndex =
                  deleteActionIndex < 0 ? Infinity : deleteActionIndex;
                const firstUpdateActionIndex = blockActions.findIndex(
                  isUpdateAction,
                );
                const lastUpdateActionIndex = blockActions.reduceRight(
                  (lastIndex, current, i) =>
                    lastIndex < 0 && isUpdateAction(current) ? i : lastIndex,
                  -1,
                );
                return (
                  createActionIndex < firstUpdateActionIndex &&
                  deleteIndex > lastUpdateActionIndex
                );
              } else {
                return true;
              }
            })();

            if (canReorder && beforeAction) {
              dispatch(
                ActionCreators.reorderAction(droppedActionId, beforeAction.id),
              );
            }
          }}
        >
          {editableActions.map(({ action, id }, i) => {
            const duration = nth(i, durations) || 0;

            const isCurrentAction = id === currentActionId;

            const isCud = isCudAction(action);

            const setDeleteHoveredWithCheck: typeof setDeleteHovered = (
              newDeleteHovered,
            ) => {
              if (action.type === cudActionType.create) {
                setDeleteHovered(newDeleteHovered);
              }
            };

            const precedingActionIndex = i - 1;
            const precedingAction =
              precedingActionIndex >= 0
                ? editableActions[precedingActionIndex]
                : undefined;
            const followingActionIndex = i + 1;
            const followingAction = nth(followingActionIndex, editableActions);

            const initialValues = {
              duration,
            };

            const isActive = !skippedActionIds.includes(id);

            const isLastJumpedToAction = lastJumpedToActionId === id;

            const cardColor = color(actionTypeBackgroundColorMap[action.type]);

            const formattedActionType = startCase(action.type);

            const actionBlock: ActionBlock = isAudioAction(action)
              ? { type: 'audio', Icon: Audiotrack }
              : isTransformAction(action)
              ? { type: 'canvas', Icon: Fullscreen }
              : isCudAction(action)
              ? {
                  // * used to be able to identify delete action block type
                  type: getBlockType(action.payload.payload.id),
                  Icon:
                    getBlockType(action.payload.payload.id) === 'text'
                      ? Title
                      : Image,
                }
              : { type: 'other', Icon: CropSquare };

            const borderColor = deleteHovered
              ? theme.palette.secondary.light
              : theme.palette.primary.dark;

            return (
              <Box display="flex" key={id} height="100%">
                <Card
                  className={workspaceClassName.actionCard}
                  style={{
                    background: cardColor
                      .alpha(isCurrentAction ? 0.4 : 0.2)
                      .toString(),
                    minWidth: cardWidth,
                    height: '100%',
                    boxShadow:
                      isCud &&
                      ((action as CudAction).payload.payload.id ===
                        hoveredActionId ||
                        (action as CudAction).payload.payload.id ===
                          hoveredBlockId)
                        ? `1px 1px inset ${borderColor}, -1px -1px inset ${borderColor}`
                        : 'none',
                    position: 'relative',
                    display: 'flex',
                    flexDirection: 'column',
                    cursor: isActive ? 'pointer' : 'default',
                  }}
                  onMouseEnter={() => {
                    if (!isPlaying) {
                      // dispatch(ActionCreators.jumpToAction(id));
                      if (isCud) {
                        const actionId = (action as CudAction).payload.payload
                          .id;
                        setHoveredBlockId(actionId);
                      }
                      setHoveredCardId(id);
                    }
                  }}
                  onMouseLeave={() => {
                    if (!isPlaying) {
                      // dispatch(
                      //   ActionCreators.jumpToAction(lastJumpedToActionId),
                      // );
                      if (isCud) {
                        setHoveredBlockId(initialHoveredBlockId);
                      }
                      setHoveredCardId(initialHoveredCardId);
                    }
                  }}
                  onClick={() => {
                    if (isActive && !isPlaying) {
                      dispatch(ActionCreators.jumpToAction(id));
                      setLastJumpedToActionId(id);

                      if (currentActionId !== id) {
                        setRef(elapsedTimeRef, initialElapsedTime);
                        setElapsedTime(initialElapsedTime);
                      }

                      setTotalElapsedTime(sumPrecedingDurationMs(durations, i));

                      analytics.logEvent({ type: 'jumpToAction' });
                    }
                  }}
                >
                  {isAuthor && (
                    <Box display="flex">
                      {/* <ButtonGroup variant="text">
                        <Button>{id}</Button>
                        <Button>{actionTypeIcon[action.type]}</Button>
                      </ButtonGroup> */}
                      <List
                        style={{ padding: 0, display: 'flex', flexGrow: 1 }}
                      >
                        <ListItem
                          style={{ ...listItemStyle, cursor: 'default' }}
                        >
                          <Tooltip title={formattedActionType}>
                            <ListItemIcon style={listItemIconStyle}>
                              {actionTypeIcon[action.type]}
                            </ListItemIcon>
                          </Tooltip>
                        </ListItem>
                        <ListItem
                          style={{ ...listItemStyle, cursor: 'default' }}
                        >
                          <Tooltip title={capitalize(actionBlock.type)}>
                            <ListItemIcon style={listItemIconStyle}>
                              <actionBlock.Icon />
                            </ListItemIcon>
                          </Tooltip>
                        </ListItem>
                        <ListItem
                          {...listItemProps}
                          onClick={(e) => {
                            e.stopPropagation();

                            toggleAction(isActive)(isCurrentAction)(
                              precedingAction,
                            )(id);
                          }}
                        >
                          <Tooltip title="Toggle visibility">
                            <ListItemIcon style={listItemIconStyle}>
                              {isActive ? <VisibilityOff /> : <Visibility />}
                            </ListItemIcon>
                          </Tooltip>
                        </ListItem>
                        <ListItem
                          {...listItemProps}
                          onClick={(e) => {
                            e.stopPropagation();

                            if (isCreateAction(action)) {
                              const actionsToDelete = editableActions
                                .filter(
                                  (actionById) =>
                                    isCudActionById(actionById) &&
                                    actionById.action.payload.payload.id ===
                                      hoveredActionId,
                                )
                                .map((actionById) => actionById.id);

                              deleteActions(actionsToDelete);
                            } else {
                              deleteActionAndDuration(id);
                            }

                            // TODO prefer jumping to active action
                            // TODO handle case when "create" action is deleted
                            if (id === currentActionId) {
                              setLastJumpedToActionId(
                                followingAction
                                  ? followingAction.id
                                  : precedingAction
                                  ? precedingAction.id
                                  : -1,
                              );
                            }
                          }}
                          onMouseEnter={() => {
                            setDeleteHoveredWithCheck(true);
                          }}
                          onMouseLeave={() => {
                            setDeleteHoveredWithCheck(false);
                          }}
                        >
                          <Tooltip title="Delete action">
                            <ListItemIcon style={listItemIconStyle}>
                              <Delete />
                            </ListItemIcon>
                          </Tooltip>
                        </ListItem>
                      </List>
                      {/* {isLastJumpedToAction && (
                      <Box mr={1} mt={1}>
                        <Chip
                          label="Cursor"
                          variant="outlined"
                          color="primary"
                        />
                      </Box>
                    )} */}
                    </Box>
                  )}
                  <Box
                    display="flex"
                    flexDirection="column"
                    flex={1}
                    style={{
                      filter: skippedActionIds.includes(id)
                        ? 'blur(1px)'
                        : 'none',
                    }}
                  >
                    <ActionCardForm
                      isAuthor={isAuthor}
                      action={action}
                      initialValues={initialValues}
                      onSubmit={({
                        duration: newDuration,
                        left,
                        top,
                        name,
                        scale,
                        clientX,
                        clientY,
                        x,
                        y,
                      }) => {
                        if (duration !== newDuration) {
                          setDurations(update(i, newDuration, durations));
                        }

                        const zoom: Zoom = {
                          scale: scale / 100,
                          clientX,
                          clientY,
                        };

                        const position: Position = { x, y };

                        const zoomAndPosition: ZoomAndPosition = {
                          ...zoom,
                          ...position,
                        };

                        switch (action.type) {
                          case 'update/renameImage':
                            if (action.payload.payload.block.name !== name) {
                              store.dispatch({
                                type: action.type,
                                payload: {
                                  ...action.payload,
                                  payload: {
                                    ...action.payload.payload,
                                    block: {
                                      ...action.payload.payload.block,
                                      name,
                                    },
                                  },
                                },
                                meta: {
                                  updated: true,
                                },
                              });

                              deleteAction(id);
                            }
                            break;
                          case 'update/move':
                            if (
                              action.payload.payload.left !== left ||
                              action.payload.payload.top !== top
                            ) {
                              store.dispatch({
                                type: action.type,
                                payload: {
                                  ...action.payload,
                                  payload: {
                                    ...action.payload.payload,
                                    left,
                                    top,
                                  },
                                },
                                meta: {
                                  updated: true,
                                },
                              });

                              deleteAction(id);
                            }
                            break;
                          case 'transform/scale/set': {
                            const currentZoom: Zoom = {
                              ...action.payload,
                              scale: formatUpTo2Decimals(action.payload.scale),
                            };
                            if (!equals(currentZoom, zoom)) {
                              store.dispatch({
                                type: action.type,
                                payload: zoom,
                                meta: {
                                  updated: true,
                                },
                              });

                              deleteAction(id);
                            }

                            break;
                          }
                          case 'transform/position/set': {
                            const currentPosition: Position = formatPosition(
                              action.payload,
                            );
                            if (!equals(currentPosition, position)) {
                              store.dispatch({
                                type: action.type,
                                payload: position,
                                meta: {
                                  updated: true,
                                },
                              });

                              deleteAction(id);
                            }

                            break;
                          }
                          case 'transform/zoom/set': {
                            const currentZoomAndPosition: ZoomAndPosition = {
                              ...action.payload,
                              scale: formatUpTo2Decimals(action.payload.scale),
                              x: formatCoordinate(action.payload.x),
                              y: formatCoordinate(action.payload.y),
                            };

                            if (
                              !equals(currentZoomAndPosition, zoomAndPosition)
                            ) {
                              store.dispatch({
                                type: action.type,
                                payload: zoomAndPosition,
                                meta: {
                                  updated: true,
                                },
                              });

                              deleteAction(id);
                            }

                            break;
                          }
                          default:
                            break;
                        }
                      }}
                    />

                    <Box height={progressHeight}>
                      {id === currentActionId && nextAction && (
                        <Progress
                          duration={duration}
                          paused={!isPlaying}
                          stopped={isPlaybackStopped(isPlaying, elapsedTime)}
                        />
                      )}
                    </Box>
                  </Box>
                </Card>
                <Box
                  style={{ minWidth: 10, maxWidth: 10, position: 'relative' }}
                >
                  {isLastJumpedToAction && (
                    <Tooltip title="Cursor for inserting" placement="top">
                      <ArrowDropDown
                        color="primary"
                        style={{ position: 'absolute', top: -15, left: -7 }}
                      />
                    </Tooltip>
                  )}
                </Box>
              </Box>
            );
          })}
        </GridLayout>
      </div>
    </Box>
  );
};

const ConnectedMonitor = connect(
  (state: Omit<MonitorProps, 'dispatch'>) => state,
)(StoryMonitor);

const Timeline = () => (
  <Provider store={store.liftedStore}>
    <ConnectedMonitor />
  </Provider>
);

export default Timeline;
