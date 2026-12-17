import { createSelector } from 'reselect';
import { State } from '../reducer';

export const selectImageLibrary = ({ imageLibrary }: State) => imageLibrary;

export const selectLibraryImageTotal = createSelector(
  selectImageLibrary,
  ({ total }) => total,
);

export const selectLibraryImages = createSelector(
  selectImageLibrary,
  ({ images }) => images,
);

export const selectAreLibraryImagesLoading = createSelector(
  selectLibraryImages,
  (images) => Object.values(images).some((value) => value === 'loading'),
);
