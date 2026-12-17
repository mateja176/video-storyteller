/* eslint-disable indent */

import { ExtendedLoadingStatus, WithId } from 'models';
import { StoryWithId } from 'pages/Canvas/CanvasContext';
import { update } from 'ramda';
import { ActionType, createAction, createAsyncAction } from 'typesafe-actions';
import { createReducer, toObject } from 'utils';

export type Durations = number[];

export interface MediaUrlRecord {
  [ref: string]: string;
}

export interface CanvasState {
  saveStoryStatus: ExtendedLoadingStatus;
  durations: Durations;
  stories: StoryWithId[];
  mediaUrls: MediaUrlRecord;
  fetchStoryStatus: ExtendedLoadingStatus;
  fetchStoriesStatus: ExtendedLoadingStatus;
  currentStoryId: StoryWithId['id'];
}

export const initialCanvasState: CanvasState = {
  saveStoryStatus: 'not started',
  durations: [],
  stories: [],
  mediaUrls: {},
  fetchStoryStatus: 'not started',
  fetchStoriesStatus: 'not started',
  currentStoryId: '',
};

export const resolveMediaUrl = (
  ref: string,
  mediaUrls: MediaUrlRecord,
): string => {
  if (!ref) {
    return '';
  }
  if (ref.indexOf('media://') === 0) {
    return mediaUrls[ref] || '';
  }
  return ref;
};

export const mergeMediaUrlsType = 'canvas/mediaUrls/merge';
export const createMergeMediaUrls = createAction(
  mergeMediaUrlsType,
  (payload: MediaUrlRecord) => payload,
)();
export type CreateMergeMediaUrls = typeof createMergeMediaUrls;
export type MergeMediaUrlsAction = ReturnType<CreateMergeMediaUrls>;

export const setDurationsType = 'canvas/durations/set';
export const createSetDurations = createAction(
  setDurationsType,
  (payload: CanvasState['durations']) => payload,
)();
export type CreateSetDurations = typeof createSetDurations;
export type SetDurationsAction = ReturnType<CreateSetDurations>;

export const saveStoryTypes = [
  'canvas/saveStory/request',
  'canvas/saveStory/success',
  'canvas/saveStory/failure',
] as const;
export const saveStoryType = toObject(saveStoryTypes);
export const createSaveStory = createAsyncAction(...saveStoryTypes)<
  StoryWithId,
  void,
  void
>();

export type CreateSaveStory = typeof createSaveStory;
export type SaveStoryRequest = ReturnType<CreateSaveStory['request']>;
export type SaveStorySuccess = ReturnType<CreateSaveStory['success']>;
export type SaveStoryFailure = ReturnType<CreateSaveStory['failure']>;
export type SaveStoryAction = ActionType<CreateSaveStory>;

export const createUpdateStory = createAsyncAction(
  'canvas/stories/updateOne/request',
  'canvas/stories/updateOne/success',
  'canvas/stories/updateOne/failure',
)<Partial<Omit<StoryWithId, 'id'>> & WithId, void, void>();
export type CreateUpdateStory = typeof createUpdateStory;
export type UpdateStoryAction = ActionType<CreateUpdateStory>;

export const subscribeToStories = createAsyncAction(
  'canvas/stories/subscribe/request',
  'canvas/stories/subscribe/success',
  'canvas/stories/subscribe/failure',
)<void, void, void>();
export type SubscribeToStories = typeof subscribeToStories;
export type SubscribeToStoriesAction = ActionType<SubscribeToStories>;
export type SubscribeToStoriesRequest = ReturnType<
  SubscribeToStories['request']
>;
export type SubscribeToStoriesSuccess = ReturnType<
  SubscribeToStories['success']
>;
export type SubscribeToStoriesFailure = ReturnType<
  SubscribeToStories['failure']
>;

export const addStoryType = 'canvas/story/add';
export const createAddStory = createAction(
  addStoryType,
  (payload: StoryWithId) => payload,
)();
export type CreateAddStory = typeof createAddStory;
export type AddStoryAction = ReturnType<CreateAddStory>;

export const setOneType = 'canvas/stories/SetOne';
export const createSetOne = createAction(
  setOneType,
  (payload: StoryWithId) => payload,
)();
export type CreateSetOne = typeof createSetOne;
export type SetOneAction = ReturnType<CreateSetOne>;

export const setDeleteStoryType = 'canvas/stories/deleteOne';
export const createDeleteStory = createAction(
  setDeleteStoryType,
  (payload: Pick<StoryWithId, 'id'>) => payload,
)();
export type CreateDeleteStory = typeof createDeleteStory;
export type DeleteStoryAction = ReturnType<CreateDeleteStory>;

export const fetchStoryTypes = [
  'canvas/stories/fetchOne/request',
  'canvas/stories/fetchOne/success',
  'canvas/stories/fetchOne/failure',
] as const;
export const fetchStoryType = toObject(fetchStoryTypes);
export const createFetchStory = createAsyncAction(...fetchStoryTypes)<
  StoryWithId['id'],
  StoryWithId,
  void
>();
export type CreateFetchStory = typeof createFetchStory;
export type FetchStoryAction = ActionType<CreateFetchStory>;

export const fetchStoriesTypes = [
  'canvas/fetchStories/request',
  'canvas/fetchStories/success',
  'canvas/fetchStories/failure',
] as const;
export const fetchStoriesType = toObject(fetchStoriesTypes);
export const createFetchStories = createAsyncAction(...fetchStoriesTypes)<
  void,
  Pick<CanvasState, 'stories'>,
  void
>();
export type CreateFetchStories = typeof createFetchStories;
export type FetchStoriesAction = ActionType<typeof createFetchStories>;

export const setCurrentStoryIdType = 'canvas/currentStoryId/set';
export const createSetCurrentStoryId = createAction(
  setCurrentStoryIdType,
  (payload: Pick<CanvasState, 'currentStoryId'>) => payload,
)();
export type CreateSetCurrentStoryId = typeof createSetCurrentStoryId;
export type SetCurrentStoryIdAction = ReturnType<CreateSetCurrentStoryId>;

export type CanvasAction =
  | MergeMediaUrlsAction
  | SubscribeToStoriesAction
  | AddStoryAction
  | SetOneAction
  | DeleteStoryAction
  | SetCurrentStoryIdAction
  | FetchStoryAction
  | FetchStoriesAction
  | SetDurationsAction
  | SaveStoryAction
  | UpdateStoryAction;

const upsertStory = (
  stories: StoryWithId[],
  story: StoryWithId,
): StoryWithId[] => {
  const storyIndex = stories.findIndex(({ id }) => id === story.id);
  return storyIndex > -1
    ? update(storyIndex, story, stories)
    : [story].concat(stories);
};

export const canvas = createReducer(initialCanvasState)<CanvasAction>({
  'canvas/mediaUrls/merge': (state, { payload }) => ({
    ...state,
    mediaUrls: {
      ...state.mediaUrls,
      ...payload,
    },
  }),
  'canvas/stories/subscribe/request': (state) => ({
    ...state,
    fetchStoriesStatus: 'in progress',
  }),
  'canvas/stories/subscribe/success': (state) => ({
    ...state,
    fetchStoriesStatus: 'completed',
  }),
  'canvas/stories/subscribe/failure': (state) => ({
    ...state,
    fetchStoriesStatus: 'failed',
  }),
  'canvas/story/add': (state, { payload: story }) => ({
    ...state,
    stories: upsertStory(state.stories, story),
  }),
  'canvas/stories/SetOne': (state, { payload }) => ({
    ...state,
    stories: upsertStory(state.stories, payload),
  }),
  'canvas/stories/deleteOne': (state, { payload: { id } }) => ({
    ...state,
    stories: state.stories.filter((story) => story.id !== id),
  }),
  'canvas/currentStoryId/set': (state, { payload: { currentStoryId } }) => ({
    ...state,
    currentStoryId,
  }),
  'canvas/stories/fetchOne/request': (state) => ({
    ...state,
    fetchStoryStatus: 'in progress',
  }),
  'canvas/stories/fetchOne/success': (state, { payload: story }) => ({
    ...state,
    fetchStoryStatus: 'completed',
    stories: upsertStory(state.stories, story),
  }),
  'canvas/stories/fetchOne/failure': (state) => ({
    ...state,
    fetchStoryStatus: 'failed',
  }),
  'canvas/fetchStories/request': (state) => ({
    ...state,
    fetchStoriesStatus: 'in progress',
  }),
  'canvas/fetchStories/failure': (state) => ({
    ...state,
    fetchStoriesStatus: 'failed',
  }),
  'canvas/fetchStories/success': (state, { payload: { stories } }) => {
    const storyIds = state.stories.map(({ id }) => id);

    return {
      ...state,
      fetchStoriesStatus: 'completed',
      stories: state.stories.concat(
        stories.filter(({ id }) => !storyIds.includes(id)),
      ),
    };
  },
  'canvas/durations/set': (state, { payload }) => ({
    ...state,
    durations: payload,
  }),
  'canvas/saveStory/request': (state) => ({
    ...state,
    saveStoryStatus: 'in progress',
  }),
  'canvas/saveStory/success': (state) => ({
    ...state,
    saveStoryStatus: 'completed',
  }),
  'canvas/saveStory/failure': (state) => ({
    ...state,
    saveStoryStatus: 'failed',
  }),
  'canvas/stories/updateOne/request': (state) => ({
    ...state,
    saveStoryStatus: 'in progress',
  }),
  'canvas/stories/updateOne/success': (state) => ({
    ...state,
    saveStoryStatus: 'completed',
  }),
  'canvas/stories/updateOne/failure': (state) => ({
    ...state,
    saveStoryStatus: 'failed',
  }),
});
