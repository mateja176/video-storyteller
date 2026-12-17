import LogRocket from 'logrocket';
import { Module } from 'models';
import { applyMiddleware, createStore, Middleware } from 'redux';
import { composeWithDevTools } from 'redux-devtools-extension';
import { createEpicMiddleware } from 'redux-observable';
import thunk from 'redux-thunk';
import { epic, epicDependencies, EpicDependencies } from './epic';
import reducer, { Action, State } from './reducer';

const REDACTED = '[redacted]';

const SECRET_KEYS = [
  'ststokenmanager',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'id_token',
  'code_verifier',
  'codeverifier',
  'token',
  'access_token',
  'client_secret',
  'authorization',
];

const isSecretKey = (key: string): boolean =>
  SECRET_KEYS.includes(key.toLowerCase());

const hasSecretValue = (value: unknown): boolean => {
  if (typeof value === 'string') {
    return value !== '';
  }
  return value !== null && value !== undefined && typeof value === 'object';
};

const isPlainObject = (
  value: unknown,
): value is { [key: string]: unknown } => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const sanitizeValue = (
  value: unknown,
  seen: ReadonlyArray<unknown> = [],
): unknown => {
  if (!value || typeof value !== 'object' || seen.includes(value)) {
    return value;
  }

  const nextSeen = [...seen, value];

  if (Array.isArray(value)) {
    const sanitizedItems = value.map(item => sanitizeValue(item, nextSeen));
    const changed = sanitizedItems.some((item, index) => item !== value[index]);
    return changed ? sanitizedItems : value;
  }

  if (!isPlainObject(value)) {
    return value;
  }

  const entries = Object.entries(value);
  const sanitizedEntries = entries.map(([key, entryValue]): [
    string,
    unknown,
  ] => {
    if (isSecretKey(key) && hasSecretValue(entryValue)) {
      return [key, REDACTED];
    }
    return [key, sanitizeValue(entryValue, nextSeen)];
  });

  const changed = sanitizedEntries.some(
    ([, sanitizedEntryValue], index) =>
      sanitizedEntryValue !== entries[index][1],
  );
  if (!changed) {
    return value;
  }

  return sanitizedEntries.reduce<{ [key: string]: unknown }>(
    (acc, [key, entryValue]) => ({ ...acc, [key]: entryValue }),
    {},
  );
};

export const sanitizeLogRocketAction = <T extends { payload?: unknown }>(
  action: T,
): T => {
  if (!action || typeof action !== 'object') {
    return action;
  }
  return sanitizeValue(action) as T;
};

export const sanitizeLogRocketState = <T>(state: T): T => {
  if (!state || typeof state !== 'object') {
    return state;
  }
  return sanitizeValue(state) as T;
};

const epicMiddleware = createEpicMiddleware<
  Action,
  Action,
  State,
  EpicDependencies
>({
  dependencies: epicDependencies,
});

const middleware: Middleware[] = [epicMiddleware, thunk];
const devMiddleware = middleware;

export default () => {
  if (process.env.NODE_ENV === 'development') {
    const store = createStore(
      reducer,
      composeWithDevTools(applyMiddleware(...devMiddleware)),
    );

    epicMiddleware.run(epic);

    if ('hot' in module) {
      (module as Module).hot.accept('./reducer', () =>
        store.replaceReducer(reducer),
      );
    }
    return store;
  } else {
    const store = createStore(
      reducer,
      applyMiddleware(
        ...middleware.concat(
          LogRocket.reduxMiddleware({
            actionSanitizer: sanitizeLogRocketAction,
            stateSanitizer: sanitizeLogRocketState,
          }),
        ),
      ),
    );

    epicMiddleware.run(epic);

    return store;
  }
};
