/* eslint-disable camelcase */

import {
  IconfinderResponse,
  LibraryImages,
  LibraryImagesRequestParams,
} from 'models/iconFinder';
import { WithStartIndex } from 'models/infiniteLoader';
import { range } from 'ramda';
import { IndexRange } from 'react-virtualized';
import { ActionType, createAction, createAsyncAction } from 'typesafe-actions';
import { createReducer } from 'utils';

export interface ImageLibraryState {
  query: string;
  images: LibraryImages;
  total: number;
}

export const libraryImagePageSize = 30;
// The proxy accepts offsets through 5000.
export const libraryImageResultLimit = 5001;

export const initialImageLibraryState: ImageLibraryState = {
  query: '',
  images: {},
  total: libraryImagePageSize,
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

export const createSetImageLibraryQuery = createAction('imageLibrary/query')<
  string
>();

export type ImageLibraryAction =
  | FetchLibraryImagesAction
  | ReturnType<typeof createSetImageLibraryQuery>;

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
  ) => {
    const total = Math.min(libraryImageResultLimit, total_count);

    return {
      ...state,
      total,
      images: Object.fromEntries(
        Object.entries(
          icons.reduce(
            (images, icon, i) => ({ ...images, [i + startIndex]: icon }),
            state.images,
          ),
        ).filter(([index]) => Number(index) < total),
      ),
    };
  },
  'libraryImages/fetch/failure': (
    state,
    { payload: { startIndex, stopIndex } },
  ) => ({
    ...state,
    images: range(startIndex, Math.min(stopIndex + 1, state.total)).reduce(
      (images, i) => ({ ...images, [i]: { startIndex, stopIndex } }),
      state.images,
    ),
  }),
  'imageLibrary/query': (_, { payload: query }) => ({
    ...initialImageLibraryState,
    query,
  }),
});
