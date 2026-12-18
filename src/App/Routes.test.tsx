import { createMuiTheme, ThemeProvider } from '@material-ui/core';
import { act, render } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import { StoryWithId } from 'pages/Canvas/CanvasContext';
import React from 'react';
import { Provider } from 'react-redux';
import { Router } from 'react-router-dom';
import { applyMiddleware, createStore } from 'redux';
import { createEpicMiddleware } from 'redux-observable';
import { api, authService } from 'services';
import {
  Action,
  createSetUser,
  initialUser,
  reducer,
  State,
} from 'store';
import { fetchStory } from 'store/epic/canvas';
import Routes from './Routes';

const theme = createMuiTheme();

const flushPromises = () =>
  act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });

const renderRoutes = (
  initialEntry: string,
  isSignedIn: boolean,
  withStoryEpic = false,
) => {
  const store = (() => {
    if (!withStoryEpic) {
      return createStore(reducer);
    }
    const middleware = createEpicMiddleware<Action, Action, State>();
    const created = createStore(reducer, applyMiddleware(middleware));
    middleware.run(fetchStory);
    return created;
  })();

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
    store,
  };
};

beforeEach(() => {
  window.localStorage.setItem('shouldRunTour', 'false');
});

afterEach(() => {
  jest.restoreAllMocks();
  window.localStorage.clear();
});

describe('Routes', () => {
  it('renders Signin when signed out on protected routes', () => {
    const { getByText } = renderRoutes('/profile', false);

    expect(getByText('Sign in')).toBeInTheDocument();
  });

  it('renders Signin when signed out on bare /canvas without a storyId', () => {
    const { getByText } = renderRoutes('/canvas', false);

    expect(getByText('Sign in')).toBeInTheDocument();
  });

  it('mounts /auth/callback even when signed out and redirects after code exchange', async () => {
    jest.spyOn(authService, 'handleCallback').mockResolvedValueOnce({
      user: {
        ...initialUser,
        uid: 'user-1',
      },
      returnTo: '/profile',
    });

    const { history } = renderRoutes(
      '/auth/callback?code=abc&state=xyz',
      false,
    );

    await flushPromises();
    expect(history.location.pathname).toBe('/profile');
  });

  it('loads a public story and hidden audio element on /canvas/:storyId without signing in', async () => {
    const publicStory: StoryWithId = {
      id: 'pub-story-1',
      name: 'Public Demo',
      authorId: 'author-1',
      isPublic: true,
      audioId: 'aud-1',
      audioSrc: 'media://audio/aud-1',
      durations: [1000, 1000],
      actions: [
        {
          type: 'audio/set',
          payload: {
            id: 'aud-1',
            downloadUrl: 'media://audio/aud-1',
          },
        },
        {
          type: 'create',
          payload: {
            type: 'image',
            payload: {
              id: 'block-1',
              top: 10,
              left: 20,
              width: 100,
              height: 100,
              block: {
                name: 'scene.png',
                downloadUrl: 'media://image/img-1',
              },
            },
          },
        },
      ],
    };

    jest.spyOn(authService, 'getBearerToken').mockReturnValue(null);
    const publicSpy = jest
      .spyOn(api, 'getPublicStory')
      .mockResolvedValueOnce({
        story: publicStory,
        mediaUrls: {
          'media://image/img-1':
            '/api/public/stories/pub-story-1/media/image/img-1',
          'media://audio/aud-1':
            '/api/public/stories/pub-story-1/media/audio/aud-1',
        },
      });

    const { container, getByAltText, queryByText } = renderRoutes(
      '/canvas/pub-story-1',
      false,
      true,
    );

    expect(queryByText('Sign in')).toBeNull();
    await act(async () => {
      await import('pages/Canvas');
    });
    await flushPromises();
    expect(publicSpy).toHaveBeenCalledWith('pub-story-1');

    const img = getByAltText('scene.png');
    expect(img).toHaveAttribute(
      'src',
      '/api/public/stories/pub-story-1/media/image/img-1',
    );

    const audio = container.querySelector('audio#aud-1');
    expect(audio).not.toBeNull();
    expect(audio).toHaveAttribute(
      'src',
      '/api/public/stories/pub-story-1/media/audio/aud-1',
    );
  });

  it('renders an unavailable state when anonymous /canvas/:storyId returns 404', async () => {
    jest.spyOn(authService, 'getBearerToken').mockReturnValue(null);
    jest
      .spyOn(api, 'getPublicStory')
      .mockRejectedValueOnce(
        Object.assign(new Error('Story not found.'), {
          status: 404,
          code: 'not_found',
        }),
      );

    const { getByRole, getByText } = renderRoutes(
      '/canvas/unpublished-story',
      false,
      true,
    );

    await flushPromises();
    expect(getByRole('alert')).toBeInTheDocument();
    expect(getByText('Story unavailable')).toBeInTheDocument();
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
