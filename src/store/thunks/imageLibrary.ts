import { ThunkAction } from 'redux-thunk';
import { isLibraryImagesRequestParams } from 'utils/iconFinder';
import { Action, State } from '../reducer';
import {
  createFetchLibraryImages,
  libraryImagePageSize,
} from '../slices/imageLibrary';

export const fetchLibraryImagesThunk = (
  query: string,
  startIndex: number,
  retry = false,
): ThunkAction<void, State, void, Action> => (dispatch, getState) => {
  const { imageLibrary } = getState();
  if (
    !query ||
    query !== imageLibrary.query ||
    startIndex >= imageLibrary.total
  ) {
    return;
  }

  const row = imageLibrary.images[startIndex];
  if (retry ? !row || !isLibraryImagesRequestParams(row) : row !== undefined) {
    return;
  }

  const stopIndex =
    Math.min(startIndex + libraryImagePageSize, imageLibrary.total) - 1;
  dispatch(createFetchLibraryImages.request({ query, startIndex, stopIndex }));
};
