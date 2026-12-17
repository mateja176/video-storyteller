import { mediaItemToStorageFile } from 'models';
import { Epic, ofType } from 'redux-observable';
import { defer, from, of } from 'rxjs';
import { catchError, mergeMap } from 'rxjs/operators';
import { api, MediaUrlMap } from 'services';
import { getType } from 'typesafe-actions';
import { Action, State } from '../reducer';
import {
  AddFileAction,
  createFetchFiles,
  createFile,
  createMergeMediaUrls,
  FetchFilesFailureAction,
  FetchFilesRequestAction,
  FetchFilesSuccessAction,
  MergeMediaUrlsAction,
} from '../slices';

const fetchFiles: Epic<
  Action,
  | AddFileAction
  | MergeMediaUrlsAction
  | FetchFilesSuccessAction
  | FetchFilesFailureAction,
  State
> = action$ =>
  action$.pipe(
    ofType<Action, FetchFilesRequestAction>(getType(createFetchFiles.request)),
    mergeMap(({ payload: { path } }) => {
      const kind = path === 'audio' ? 'audio' : 'image';
      return defer(() => api.listMedia(kind)).pipe(
        mergeMap(({ items }) => {
          const mediaUrls = items.reduce<MediaUrlMap>(
            (acc, item) => ({ ...acc, [item.mediaRef]: item.downloadUrl }),
            {},
          );
          const mergeAction =
            items.length > 0 ? [createMergeMediaUrls(mediaUrls)] : [];
          const fileActions = items.map(item =>
            createFile(mediaItemToStorageFile(item)),
          );
          return from([
            ...mergeAction,
            ...fileActions,
            createFetchFiles.success(),
          ]);
        }),
        catchError(error => of(createFetchFiles.failure(error))),
      );
    }),
  );

export default [fetchFiles];
