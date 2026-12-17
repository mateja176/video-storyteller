/* eslint-disable camelcase */

import { auth } from 'firebase/app';
import 'firebase/auth';
import { createIconFinderSearchUrl, IconfinderResponse } from 'models';
import { Epic, ofType } from 'redux-observable';
import { defer, of } from 'rxjs';
import { ajax } from 'rxjs/ajax';
import {
  catchError,
  filter,
  map,
  mergeMap,
  switchMap,
  takeUntil,
} from 'rxjs/operators';
import { getType } from 'typesafe-actions';
import { Action, State } from '../reducer';
import {
  createFetchLibraryImages,
  FetchLibraryImagesFailure,
  FetchLibraryImagesRequest,
  FetchLibraryImagesSuccess,
} from '../slices';

const readSearchAuthorization = (): Promise<string | null> => {
  const { currentUser } = auth();
  if (!currentUser) {
    return Promise.resolve(null);
  }
  return currentUser.getIdToken().then(
    (idToken) => (idToken ? `Bearer ${idToken}` : null),
    () => null,
  );
};

const searchFailure = (startIndex: number, stopIndex: number) =>
  createFetchLibraryImages.failure({ startIndex, stopIndex });

export type FetchImagesEpic = Epic<
  Action,
  FetchLibraryImagesSuccess | FetchLibraryImagesFailure,
  State
>;

export const fetchImages: FetchImagesEpic = (action$, state$) =>
  action$.pipe(
    ofType<Action, FetchLibraryImagesRequest>(
      getType(createFetchLibraryImages.request),
    ),
    mergeMap(({ payload: { query, startIndex, stopIndex } }) =>
      defer(readSearchAuthorization).pipe(
        switchMap((authorization) => {
          if (!authorization) {
            return of(searchFailure(startIndex, stopIndex));
          }
          return ajax({
            url: createIconFinderSearchUrl({
              query,
              offset: startIndex,
              count: stopIndex - startIndex + 1,
            }),
            headers: {
              Authorization: authorization,
            },
          }).pipe(
            map(({ response }) => response as IconfinderResponse),
            map(({ icons, total_count }) => {
              const expected =
                Math.min(total_count, stopIndex + 1) - startIndex;
              if (icons.length < expected) {
                return searchFailure(startIndex, stopIndex);
              }
              return createFetchLibraryImages.success({
                icons,
                total_count,
                startIndex,
              });
            }),
          );
        }),
        catchError(() => of(searchFailure(startIndex, stopIndex))),
        takeUntil(
          state$.pipe(
            filter(({ imageLibrary }) => imageLibrary.query !== query),
          ),
        ),
      ),
    ),
  );
