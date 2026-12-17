import LogRocket from 'logrocket';
import { Module } from 'models';
import { applyMiddleware, createStore, Middleware } from 'redux';
import { composeWithDevTools } from 'redux-devtools-extension';
import { createEpicMiddleware } from 'redux-observable';
import thunk from 'redux-thunk';
import { epic, epicDependencies, EpicDependencies } from './epic';
import reducer, { Action, State } from './reducer';

const SECRET_PAYLOAD_KEYS = [
  'token',
  'access_token',
  'client_secret',
  'authorization',
  'Authorization',
];

const isSecretString = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

export const sanitizeLogRocketAction = <T extends { payload?: unknown }>(
  action: T,
): T => {
  if (
    !action ||
    typeof action !== 'object' ||
    !action.payload ||
    typeof action.payload !== 'object'
  ) {
    return action;
  }
  const payload = action.payload as { [key: string]: unknown };
  const redactedFields = SECRET_PAYLOAD_KEYS.reduce<{ [key: string]: string }>(
    (acc, key) =>
      isSecretString(payload[key]) ? { ...acc, [key]: '[redacted]' } : acc,
    {},
  );
  const rawHeaders = payload.headers;
  const headerEntries =
    rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)
      ? Object.entries(rawHeaders as { [key: string]: unknown })
      : [];
  const redactedHeaders = headerEntries.reduce<{ [key: string]: unknown }>(
    (acc, [key, value]) => ({
      ...acc,
      [key]:
        key.toLowerCase() === 'authorization' && isSecretString(value)
          ? '[redacted]'
          : value,
    }),
    {},
  );
  const headersChanged = headerEntries.some(
    ([key, value]) => redactedHeaders[key] !== value,
  );
  if (Object.keys(redactedFields).length === 0 && !headersChanged) {
    return action;
  }
  return {
    ...action,
    payload: {
      ...payload,
      ...redactedFields,
      ...(headerEntries.length > 0 ? { headers: redactedHeaders } : {}),
    },
  };
};

type SanitizableState = { imageLibrary?: { token?: unknown } };

export const sanitizeLogRocketState = <T extends SanitizableState>(
  state: T,
): T => {
  if (
    !state ||
    typeof state !== 'object' ||
    !state.imageLibrary ||
    typeof state.imageLibrary !== 'object' ||
    !('token' in state.imageLibrary)
  ) {
    return state;
  }
  return {
    ...state,
    imageLibrary: {
      ...state.imageLibrary,
      token: '[redacted]',
    },
  };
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
      composeWithDevTools(
        applyMiddleware(
          ...middleware.concat(
            LogRocket.reduxMiddleware({
              actionSanitizer: sanitizeLogRocketAction,
              stateSanitizer: sanitizeLogRocketState,
            }),
          ),
        ),
      ),
    );

    epicMiddleware.run(epic);

    return store;
  }
};
