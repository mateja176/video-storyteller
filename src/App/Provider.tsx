import { fontsWithWeights } from 'components';
import LogRocket from 'logrocket';
import setupLogRocketReact from 'logrocket-react';
import React, { FC } from 'react';
import GoogleFontLoader from 'react-google-font-loader';
import { Provider as StoreProvider } from 'react-redux';
import { Router } from 'react-router-dom';
import { env, history } from 'services';
import configureStore from 'store';
import { Context, IContext, initialContext } from './Context';

const store = configureStore();

type WithHeaders = { headers?: { [key: string]: string | undefined } };

export const sanitizeLogRocketNetworkRequest = <T extends WithHeaders>(
  request: T,
): T => {
  const currentHeaders = request.headers;
  if (!currentHeaders) {
    return request;
  }
  const headers = Object.keys(currentHeaders).reduce<{
    [key: string]: string | undefined;
  }>(
    (acc, key) => ({
      ...acc,
      [key]:
        key.toLowerCase() === 'authorization' && currentHeaders[key]
          ? '[redacted]'
          : currentHeaders[key],
    }),
    {},
  );
  const changed = Object.keys(headers).some(
    (key) => headers[key] !== currentHeaders[key],
  );
  if (!changed) {
    return request;
  }
  return { ...request, headers };
};

export interface ProviderProps {}

const Provider: FC<ProviderProps> = ({ children }) => {
  React.useEffect(() => {
    if (process.env.NODE_ENV === 'production' && env.logRocketId) {
      LogRocket.init(env.logRocketId, {
        network: {
          requestSanitizer: (request) =>
            request.url.includes('/api/image-generation')
              ? null
              : sanitizeLogRocketNetworkRequest(request),
        },
      });

      setupLogRocketReact(LogRocket);
    }
  }, []);

  const [deleteAll, _setDeleteAll] = React.useState(
    () => initialContext.deleteAll,
  );
  const setDeleteAll: IContext['setDeleteAll'] = (newDeleteAll) => {
    _setDeleteAll(() => newDeleteAll);
  };

  return (
    <Router history={history}>
      <StoreProvider store={store}>
        <Context.Provider
          value={{
            deleteAll,
            setDeleteAll,
          }}
        >
          <GoogleFontLoader fonts={fontsWithWeights} />
          {children}
        </Context.Provider>
      </StoreProvider>
    </Router>
  );
};

export default Provider;
