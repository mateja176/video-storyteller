import {
  colors,
  createMuiTheme,
  ThemeOptions,
  ThemeProvider,
} from '@material-ui/core';
import { Snackbar } from 'components';
import { CreateSimpleAction, WithColors } from 'models';
import React, { FC, useEffect } from 'react';
import { hot } from 'react-hot-loader';
import { connect, useSelector } from 'react-redux';
import { useHistory } from 'react-router';
import { analytics, env } from 'services';
import {
  createFetchAuthState,
  selectAuthStatus,
  selectIsSignedIn,
  selectTheme,
  State,
} from 'store';
import { Context } from './Context';
import Layout from './Layout';
import Routes from './Routes';

declare module '@material-ui/core/styles' {
  interface Theme extends WithColors {}
}

export const isAnonymousAllowedPath = (pathname: string): boolean =>
  /^\/canvas\/[A-Za-z0-9_-]+$/.test(pathname) ||
  /^\/auth\/callback\/?$/.test(pathname);

export interface AppProps {
  isSignedIn: ReturnType<typeof selectIsSignedIn>;
  themeOptions: ThemeOptions;
  getAuthState: CreateSimpleAction;
}

const App: FC<AppProps> = ({ getAuthState, isSignedIn, themeOptions }) => {
  const { deleteAll } = React.useContext(Context);

  const history = useHistory();

  useEffect(() => {
    getAuthState();
  }, [getAuthState]);

  const authStatus = useSelector(selectAuthStatus);

  React.useEffect(() => {
    if (
      !isSignedIn &&
      authStatus !== 'not started' &&
      authStatus !== 'in progress' &&
      !isAnonymousAllowedPath(history.location.pathname)
    ) {
      deleteAll();

      history.push('/');
    }
  }, [isSignedIn, authStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  const theme = createMuiTheme({
    ...themeOptions,
    colors: {
      success: {
        dark: colors.green[600],
        light: colors.green[300],
      },
    } as WithColors['colors'],
  } as ThemeOptions);

  React.useEffect(() => {
    if (env.mixpanelToken) {
      analytics.init(env.mixpanelToken);
    }

    const logError = ({ error }: ErrorEvent) => {
      if (error && error.message) {
        analytics.logEvent({
          type: 'error',
          payload: { message: error.message },
        });
      }
    };

    window.addEventListener('error', logError);

    return () => {
      window.removeEventListener('error', logError);
    };
  }, []);

  return (
    <ThemeProvider theme={theme}>
      <Layout isSignedIn={isSignedIn}>
        <Routes isSignedIn={isSignedIn} />
        <Snackbar />
      </Layout>
    </ThemeProvider>
  );
};

export default hot(module)(
  connect(
    (state: State) => ({
      themeOptions: selectTheme(state),
      isSignedIn: selectIsSignedIn(state),
    }),
    {
      getAuthState: createFetchAuthState.request,
    },
  )(App),
);
