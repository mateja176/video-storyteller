/* eslint-disable camelcase */

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { Icon } from 'models';
import React from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { applyMiddleware, createStore } from 'redux';
import { createEpicMiddleware } from 'redux-observable';
import thunk, { ThunkDispatch } from 'redux-thunk';
import { Subject } from 'rxjs';
import { ajax, AjaxResponse } from 'rxjs/ajax';
import {
  Action,
  createSetImageLibraryQuery,
  fetchLibraryImagesThunk,
  reducer,
  State,
} from 'store';
import { fetchImages } from 'store/epic';
import { storageImageWidth } from 'styles';
import Images from './Images';

const mockGetIdToken = jest.fn();

jest.mock('rxjs/ajax', () => ({ ajax: jest.fn() }));

jest.mock('firebase/app', () => ({
  __esModule: true,
  default: jest.requireActual('firebase/app'),
  auth: () => ({ currentUser: { getIdToken: mockGetIdToken } }),
}));

jest.mock('react-virtualized', () => ({
  ...jest.requireActual('react-virtualized'),
  AutoSizer: ({
    children,
  }: {
    children: (size: { height: number; width: number }) => React.ReactNode;
  }) => children({ height: 250, width: 250 }),
}));

jest.mock('react-virtualized/dist/commonjs/utils/animationFrame', () => ({
  raf: (callback: () => void) => setTimeout(callback, 16),
  caf: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
}));

jest.mock('./ImageRow', () => ({
  ImageRow: ({ tags }: Icon) => <span>{tags[0]}</span>,
}));

const request = ajax as jest.MockedFunction<typeof ajax>;
const searchUrl = 'http://localhost/iconfinderSearch';
const originalSearchUrl = process.env.REACT_APP_ICONFINDER_SEARCH_URL;

const createSearchStore = () => {
  const middleware = createEpicMiddleware<Action, Action, State>();
  const store = createStore(reducer, applyMiddleware(middleware, thunk));
  middleware.run(fetchImages);
  return store;
};

const renderDrawer = () => {
  const view = render(
    <Provider store={createSearchStore()}>
      <MemoryRouter>
        <Images />
      </MemoryRouter>
    </Provider>,
  );

  return {
    ...view,
    changeQuery: (value: string) =>
      fireEvent.change(view.getByLabelText('Search available images'), {
        target: { value },
      }),
    scrollToRow: (index: number) => {
      const grid = view.getByRole('grid');
      fireEvent.scroll(grid, {
        target: { scrollTop: index * storageImageWidth },
      });
    },
  };
};

const advance = async (milliseconds: number) => {
  await act(async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + milliseconds);
    jest.advanceTimersByTime(milliseconds);
  });
};

const queueResponse = () => {
  const response = new Subject<AjaxResponse>();
  request.mockReturnValueOnce(response);
  return response;
};

const respond = (
  response: Subject<AjaxResponse>,
  total: number,
  labels: string[],
) =>
  act(() => {
    response.next({
      response: {
        total_count: total,
        icons: labels.map((label, icon_id) => ({ icon_id, tags: [label] })),
      },
    } as AjaxResponse);
    response.complete();
  });

const requests = () =>
  request.mock.calls.map(([options]) => {
    const url = new URL(typeof options === 'string' ? options : options.url!);
    return ['query', 'offset', 'count'].map((name) =>
      url.searchParams.get(name),
    );
  });

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Date, 'now').mockReturnValue(0);
  Object.assign(process.env, { REACT_APP_ICONFINDER_SEARCH_URL: searchUrl });
  mockGetIdToken.mockReset().mockResolvedValue('fixture-token');
  request.mockReset();
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
  if (originalSearchUrl === undefined) {
    Reflect.deleteProperty(process.env, 'REACT_APP_ICONFINDER_SEARCH_URL');
  } else {
    Object.assign(process.env, {
      REACT_APP_ICONFINDER_SEARCH_URL: originalSearchUrl,
    });
  }
});

describe('imageLibrary drawer', () => {
  it('keeps the first request when a store subscriber dispatches it during query activation', async () => {
    const response = queueResponse();
    const store = createSearchStore();
    const dispatch = store.dispatch as ThunkDispatch<State, void, Action>;
    const unsubscribe = store.subscribe(() => {
      if (store.getState().imageLibrary.query === 'moon') {
        dispatch(fetchLibraryImagesThunk('moon', 0));
      }
    });

    store.dispatch(createSetImageLibraryQuery('moon'));
    await advance(0);
    respond(response, 1, ['Moon']);
    unsubscribe();

    expect(requests()).toEqual([['moon', '0', '30']]);
    expect(store.getState().imageLibrary.images[0]).toMatchObject({
      tags: ['Moon'],
    });
  });

  it('sends one request for the settled input and removes results immediately on edit', async () => {
    const response = queueResponse();
    const drawer = renderDrawer();
    drawer.changeQuery('sun');
    await advance(300);
    drawer.changeQuery('sun & moon');
    await advance(499);
    expect(requests()).toEqual([]);

    await advance(1);
    expect(requests()).toEqual([['sun & moon', '0', '30']]);
    respond(response, 1, ['Eclipse']);
    expect(drawer.getByText('Eclipse')).toBeInTheDocument();

    await advance(1000);
    expect(requests()).toHaveLength(1);

    drawer.changeQuery('stars');
    expect(drawer.queryByText('Eclipse')).toBeNull();
    drawer.changeQuery('');
    await advance(1000);
    expect(requests()).toHaveLength(1);
  });

  it('cancels an active request on change, even when the original query is entered again', async () => {
    const staleResponse = queueResponse();
    const newResponse = queueResponse();
    const drawer = renderDrawer();
    drawer.changeQuery('sun');
    await advance(500);

    drawer.changeQuery('moon');
    expect(staleResponse.observers).toHaveLength(0);
    drawer.changeQuery('sun');
    await advance(500);
    respond(newResponse, 1, ['Current']);
    respond(staleResponse, 1, ['Stale']);

    expect(requests()).toEqual([
      ['sun', '0', '30'],
      ['sun', '0', '30'],
    ]);
    expect(drawer.getByText('Current')).toBeInTheDocument();
    expect(drawer.queryByText('Stale')).toBeNull();
  });

  it('cancels a pending token lookup when the input is cleared', async () => {
    const token = new Subject<string>();
    mockGetIdToken.mockReturnValueOnce(token.toPromise());
    const drawer = renderDrawer();
    drawer.changeQuery('sun');
    await advance(500);
    expect(mockGetIdToken).toHaveBeenCalledTimes(1);

    drawer.changeQuery('');
    await act(async () => {
      token.next('fixture-token');
      token.complete();
    });
    expect(requests()).toEqual([]);
  });

  it('loads the remaining range once and retries the same range after failure', async () => {
    const first = queueResponse();
    const last = queueResponse();
    const retry = queueResponse();
    const drawer = renderDrawer();
    drawer.changeQuery('moon');
    await advance(500);
    respond(
      first,
      32,
      Array.from({ length: 30 }, (_, index) => `Moon ${index}`),
    );

    drawer.scrollToRow(24);
    await advance(0);
    drawer.scrollToRow(30);
    await advance(0);
    expect(requests()).toEqual([
      ['moon', '0', '30'],
      ['moon', '30', '2'],
    ]);

    act(() => {
      last.error(new Error('Search failed'));
    });
    await advance(200);
    fireEvent.click(drawer.getAllByRole('button', { name: 'Retry' })[0]);
    await advance(0);
    respond(retry, 32, ['Last moon', 'Last crescent']);
    expect(requests()).toEqual([
      ['moon', '0', '30'],
      ['moon', '30', '2'],
      ['moon', '30', '2'],
    ]);
    expect(drawer.getByText('Last crescent')).toBeInTheDocument();
  });

  it('keeps pending pages independent and stays within the proxy offset limit', async () => {
    const first = queueResponse();
    const middle = queueResponse();
    const last = queueResponse();
    const drawer = renderDrawer();
    drawer.changeQuery('moon');
    await advance(500);
    respond(
      first,
      6000,
      Array.from({ length: 30 }, () => 'Moon'),
    );

    drawer.scrollToRow(30);
    await advance(0);
    drawer.scrollToRow(5000);
    await advance(0);
    expect(middle.observers).toHaveLength(1);
    expect(requests()).toEqual([
      ['moon', '0', '30'],
      ['moon', '30', '30'],
      ['moon', '4980', '21'],
    ]);

    respond(
      last,
      6000,
      Array.from({ length: 21 }, () => 'Last moon'),
    );
    respond(
      middle,
      6000,
      Array.from({ length: 30 }, () => 'Middle moon'),
    );
    await advance(200);
    expect(drawer.getAllByText('Last moon').length).toBeGreaterThan(0);
  });
});
