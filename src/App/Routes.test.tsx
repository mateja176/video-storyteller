import { createMuiTheme, ThemeProvider } from '@material-ui/core';
import { render } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import React from 'react';
import { Provider } from 'react-redux';
import { Router } from 'react-router-dom';
import { createStore } from 'redux';
import { createSetUser, initialUser, reducer } from 'store';
import Routes from './Routes';

const theme = createMuiTheme();

const renderRoutes = (initialEntry: string, isSignedIn: boolean) => {
  const store = createStore(reducer);
  if (isSignedIn) {
    store.dispatch(
      createSetUser({
        ...initialUser,
        uid: 'user-1',
        displayName: 'Test Author',
        email: 'author@example.com',
      }),
    );
  }
  const history = createMemoryHistory({ initialEntries: [initialEntry] });
  const result = render(
    <Provider store={store}>
      <ThemeProvider theme={theme}>
        <Router history={history}>
          <Routes isSignedIn={isSignedIn} />
        </Router>
      </ThemeProvider>
    </Provider>,
  );

  return {
    ...result,
    history,
  };
};

describe('Routes', () => {
  it('renders Signin when signed out', () => {
    const { getByText } = renderRoutes('/profile', false);

    expect(getByText('Sign in')).toBeInTheDocument();
  });

  it('redirects /signin to / when signed in', () => {
    const { history } = renderRoutes('/signin', true);

    expect(history.location.pathname).toBe('/');
  });

  it('renders Profile at /profile when signed in', () => {
    const { getByText } = renderRoutes('/profile', true);

    expect(getByText('Test Author')).toBeInTheDocument();
    expect(getByText('author@example.com')).toBeInTheDocument();
  });

  it.each(['/list', '/store', '/checkout-form', '/count'])(
    'does not mount unrouted legacy page %s',
    path => {
      const { getByText } = renderRoutes(path, true);

      expect(getByText(/not found/i)).toBeInTheDocument();
    },
  );
});
