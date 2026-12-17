import { createMuiTheme, ThemeProvider } from '@material-ui/core';
import { act, render } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import React from 'react';
import { Provider } from 'react-redux';
import { Router } from 'react-router-dom';
import { createStore } from 'redux';
import { reducer, selectTheatricalMode } from 'store';
import Layout from './Layout';

const theme = createMuiTheme();

const renderLayout = (initialEntry: string) => {
  const store = createStore(reducer);
  const history = createMemoryHistory({ initialEntries: [initialEntry] });
  const result = render(
    <Provider store={store}>
      <ThemeProvider theme={theme}>
        <Router history={history}>
          <Layout isSignedIn={false}>
            <div>content</div>
          </Layout>
        </Router>
      </ThemeProvider>
    </Provider>,
  );

  return {
    ...result,
    store,
    history,
  };
};

describe('Layout theatrical mode query parsing', () => {
  it('enables theatrical mode when ?theatrical=true is present', () => {
    const { store, history } = renderLayout('/canvas/story-1?theatrical=true');

    expect(selectTheatricalMode(store.getState())).toBe(true);

    act(() => {
      history.push('/canvas/story-1?theatrical=false');
    });
    expect(selectTheatricalMode(store.getState())).toBe(false);
  });

  it('enables theatrical mode alongside other query parameters', () => {
    const { store } = renderLayout('/canvas?foo=bar&theatrical=true&baz=1');

    expect(selectTheatricalMode(store.getState())).toBe(true);
  });

  it.each([
    '/canvas',
    '/canvas?theatrical=false',
    '/canvas?theatrical=1',
    '/canvas?theatrical=true&theatrical=false',
    '/canvas?theatrical=true&theatrical=true',
  ])('keeps theatrical mode disabled for %s', entry => {
    const { store } = renderLayout(entry);

    expect(selectTheatricalMode(store.getState())).toBe(false);
  });

  it('ignores prototype-pollution query payloads safely', () => {
    const { store } = renderLayout(
      '/canvas?__proto__[polluted]=1&constructor[prototype][polluted]=1&theatrical=true',
    );

    expect(selectTheatricalMode(store.getState())).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
