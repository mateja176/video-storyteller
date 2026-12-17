/* eslint-disable camelcase */

import {
  IconfinderResponse,
  LibraryImages,
  LibraryImagesRequestParams,
} from 'models/iconFinder';
import { defaultMinimumBatchSize, WithStartIndex } from 'models/infiniteLoader';
import { range } from 'ramda';
import { IndexRange } from 'react-virtualized';
import { ActionType, createAction, createAsyncAction } from 'typesafe-actions';
import { createReducer } from 'utils';

export interface ImageLibraryState {
  images: LibraryImages;
  total: number;
}

export const initialImageLibraryState: ImageLibraryState = {
  images: {},
  total: defaultMinimumBatchSize * 3,
};

export const createFetchLibraryImages = createAsyncAction(
  'libraryImages/fetch/request',
  'libraryImages/fetch/success',
  'libraryImages/fetch/failure',
)<
  LibraryImagesRequestParams,
  IconfinderResponse & WithStartIndex,
  IndexRange
>();
export type CreateFetchLibraryImages = typeof createFetchLibraryImages;
export type FetchLibraryImagesRequest = ReturnType<
  CreateFetchLibraryImages['request']
>;
export type FetchLibraryImagesSuccess = ReturnType<
  CreateFetchLibraryImages['success']
>;
export type FetchLibraryImagesFailure = ReturnType<
  CreateFetchLibraryImages['failure']
>;
export type FetchLibraryImagesAction = ActionType<CreateFetchLibraryImages>;

export const createResetImageLibrary = createAction('imageLibrary/reset')();
export type CreateResetImageLibrary = typeof createResetImageLibrary;
export type ResetImageLibraryAction = ReturnType<CreateResetImageLibrary>;

export type ImageLibraryAction =
  | FetchLibraryImagesAction
  | ResetImageLibraryAction;

export const imageLibrary = createReducer(initialImageLibraryState)<
  ImageLibraryAction
>({
  'libraryImages/fetch/request': (
    state,
    { payload: { startIndex, stopIndex } },
  ) => ({
    ...state,
    images: range(startIndex, stopIndex + 1).reduce(
      (images, i) => ({ ...images, [i]: 'loading' }),
      state.images,
    ),
  }),
  'libraryImages/fetch/success': (
    state,
    { payload: { total_count, startIndex, icons } },
  ) => ({
    ...state,
    total: total_count,
    images: Object.fromEntries(
      Object.entries(
        icons.reduce(
          (images, icon, i) => ({ ...images, [i + startIndex]: icon }),
          state.images,
        ),
      ).filter(
        // * if more images were requested than were returned
        ([_, image]) => !(state.total > total_count && image === 'loading'),
      ),
    ),
  }),
  'libraryImages/fetch/failure': (
    state,
    { payload: { startIndex, stopIndex } },
  ) => ({
    ...state,
    images: range(startIndex, stopIndex + 1).reduce(
      (images, i) => ({ ...images, [i]: { startIndex, stopIndex } }),
      state.images,
    ),
  }),
  'imageLibrary/reset': (state) => ({
    ...state,
    images: initialImageLibraryState.images,
    total: initialImageLibraryState.total,
  }),
});
