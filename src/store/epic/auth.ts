import LogRocket from 'logrocket';
import { User, UserProperties } from 'models';
import { not } from 'ramda';
import { Epic, ofType } from 'redux-observable';
import { empty, from, merge, of, OperatorFunction, pipe } from 'rxjs';
import {
  catchError,
  exhaustMap,
  filter,
  first,
  map,
  mergeMapTo,
  switchMap,
  tap,
} from 'rxjs/operators';
import { analytics, authService } from 'services';
import { getType } from 'typesafe-actions';
import { removeNils } from 'utils';
import { Action, createReset, ResetAction, State } from '../reducer';
import {
  AuthStateChangeAction,
  authStateChangeType,
  createAuthStateChange,
  createFetchAuthState,
  createSetErrorSnackbar,
  createSetUser,
  createSignin,
  FetchAuthStateAction,
  SetAuthStatusAction,
  SetSnackbarAction,
  SetUserAction,
  SigninFailure,
  SigninRequest,
  SigninSuccess,
  signoutType,
  SnackbarAction,
} from '../slices';
import { EpicDependencies } from './dependencies';

type ActionWithReset = Action | ResetAction;

const authStateEpic: Epic<
  Action,
  AuthStateChangeAction | FetchAuthStateAction,
  State
> = action$ =>
  action$.pipe(
    ofType<Action, ReturnType<typeof createFetchAuthState['request']>>(
      getType(createFetchAuthState.request),
    ),
    switchMap(() => {
      authService.initSession();
      const authStateFailure$ = of(createFetchAuthState.failure());

      return merge(
        authService.authState$.pipe(
          map(createAuthStateChange),
          catchError(() => authStateFailure$),
        ),
        authService.authState$.pipe(
          first(),
          map(() => createFetchAuthState.success()),
          catchError(() => authStateFailure$),
        ),
      );
    }),
  );

const mapAuthStateChangeToUser = pipe(
  ofType<ActionWithReset, AuthStateChangeAction>(authStateChangeType),
  map(({ payload }) => payload),
);

const signIn: Epic<
  Action,
  SigninSuccess | SigninFailure | SnackbarAction,
  State
> = action$ =>
  action$.pipe(
    ofType<Action, SigninRequest>(getType(createSignin.request)),
    switchMap(() =>
      from(authService.signInWithGoogle()).pipe(
        tap(user => {
          if (user) {
            analytics.logEvent({
              type: 'signin',
              payload: {
                method: 'google',
              },
            });
            analytics.identify(user.uid);
          }
        }),
        map(() => createSignin.success()),
        catchError(({ message }) =>
          from([createSignin.failure(), createSetErrorSnackbar({ message })]),
        ),
      ),
    ),
  );

const userUpdated: Epic<
  Action,
  SetUserAction | SetAuthStatusAction,
  State
> = action$ =>
  action$.pipe(
    mapAuthStateChangeToUser,
    filter(Boolean) as OperatorFunction<User | null, User>,
    tap(({ uid, email, displayName }) => {
      const userProperties: UserProperties = {
        email,
        displayName,
      };

      LogRocket.identify(uid, removeNils(userProperties));

      analytics.setUserProperties(userProperties);
    }),
    map(createSetUser),
  );

const signedOut: Epic<ActionWithReset, ResetAction, State> = action$ =>
  action$.pipe(mapAuthStateChangeToUser, filter(not), map(createReset));

const signOut: Epic<Action, SetSnackbarAction, State, EpicDependencies> = (
  action$,
  _,
  { history },
) =>
  action$.pipe(
    ofType(signoutType),
    exhaustMap(() =>
      from(authService.signOut()).pipe(
        tap(() => {
          history.push('/');
          localStorage.clear();
          analytics.logEvent({ type: 'signout' });
        }),
        mergeMapTo(empty()),
        catchError(({ message }) => of(createSetErrorSnackbar({ message }))),
      ),
    ),
  );

export default [authStateEpic, signIn, userUpdated, signedOut, signOut];
