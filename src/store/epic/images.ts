/* eslint-disable camelcase */

import { mediaItemToStorageFile } from 'models';
import { Epic, ofType } from 'redux-observable';
import { from, of } from 'rxjs';
import {
  catchError,
  delay,
  filter,
  map,
  mergeMap,
  tap,
} from 'rxjs/operators';
import {
  analytics,
  api,
  dataUrlToBlob,
  uploadBinaryWithProgress,
} from 'services';
import { getType } from 'typesafe-actions';
import { Action, State } from '../reducer';
import { selectImageEntities } from '../selectors';
import {
  AddFileAction,
  createFile,
  createMergeMediaUrls,
  createRemoveImage,
  createSetErrorSnackbar,
  createUpdateProgress,
  createUpload,
  MergeMediaUrlsAction,
  RemoveImageAction,
  SetSnackbarAction,
  UpdateProgressAction,
} from '../slices';
import { selectState } from './operators';

const loadImageDimensions = (
  dataUrl: string,
): Promise<{ width: number; height: number }> =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.addEventListener('load', () =>
      resolve({
        width: img.naturalWidth || img.width || 1,
        height: img.naturalHeight || img.height || 1,
      }),
    );
    img.addEventListener('error', () =>
      reject(new Error('Could not decode image dimensions.')),
    );
    img.src = dataUrl; // eslint-disable-line
  });

const uploadSingleImage = async (
  name: string,
  dataUrl: string,
) => {
  const blob = dataUrlToBlob(dataUrl);
  const { width, height } = await loadImageDimensions(dataUrl);
  const upload = await api.createUploadUrl({
    kind: 'image',
    filename: name,
    contentType: blob.type || 'image/png',
    size: blob.size,
    width,
    height,
  });
  await uploadBinaryWithProgress({
    url: upload.uploadUrl,
    body: blob,
    requiredHeaders: upload.requiredHeaders,
  });
  const { item } = await api.completeUpload({
    kind: 'image',
    assetId: upload.assetId,
  });
  return item;
};

const upload: Epic<
  Action,
  UpdateProgressAction | AddFileAction | MergeMediaUrlsAction | SetSnackbarAction,
  State
> = (action$, state$) =>
  action$.pipe(
    ofType(getType(createUpload)),
    selectState(selectImageEntities)(state$),
    map(Object.entries),
    tap((images) => {
      analytics.logEvent({
        type: 'uploadImages',
        payload: {
          count: images.length,
        },
      });
    }),
    mergeMap((entities) => entities),
    mergeMap(([id, { name, dataUrl }]) =>
      from(uploadSingleImage(name, dataUrl)).pipe(
        mergeMap((item) =>
          from([
            createMergeMediaUrls({ [item.mediaRef]: item.downloadUrl }),
            createFile(mediaItemToStorageFile(item)),
            createUpdateProgress({
              id,
              uploadStatus: 'completed',
            }),
          ]),
        ),
        catchError(({ message }: Error) =>
          from([
            createUpdateProgress({ id, uploadStatus: 'not started' }),
            createSetErrorSnackbar({ message, duration: 3000 }),
          ]),
        ),
      ),
    ),
  );

const removeUploadedImage: Epic<Action, RemoveImageAction> = (action$) =>
  action$.pipe(
    ofType<Action, UpdateProgressAction>(getType(createUpdateProgress)),
    map(({ payload }) => payload),
    filter(({ uploadStatus }) => uploadStatus === 'completed'),
    delay(1000),
    mergeMap(({ id }) => of(createRemoveImage(id))),
  );

export default [upload, removeUploadedImage];
