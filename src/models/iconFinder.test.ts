import { createIconFinderSearchUrl } from './iconFinder';

describe('createIconFinderSearchUrl', () => {
  const originalApiUrl = process.env.REACT_APP_API_URL;

  afterEach(() => {
    if (originalApiUrl === undefined) {
      Reflect.deleteProperty(process.env, 'REACT_APP_API_URL');
    } else {
      Object.assign(process.env, { REACT_APP_API_URL: originalApiUrl });
    }
  });

  it('sends the user query, offset, and count without client-side filters', () => {
    const url = new URL(
      createIconFinderSearchUrl(
        {
          query: 'red cat&premium=true',
          offset: 20,
          count: 10,
        },
        'https://example.test/api/iconfinder/search',
      ),
    );

    expect(url.origin + url.pathname).toBe(
      'https://example.test/api/iconfinder/search',
    );
    expect(url.searchParams.get('query')).toBe('red cat&premium=true');
    expect(url.searchParams.get('premium')).toBeNull();
    expect(url.searchParams.get('license')).toBeNull();
    expect(url.searchParams.get('offset')).toBe('20');
    expect(url.searchParams.get('count')).toBe('10');
  });

  it('defaults to same-origin /api/iconfinder/search when REACT_APP_API_URL is empty', () => {
    Object.assign(process.env, { REACT_APP_API_URL: '' });
    const result = createIconFinderSearchUrl({
      query: 'cat',
      offset: 0,
      count: 10,
    });
    expect(result).toBe('/api/iconfinder/search?query=cat&offset=0&count=10');
  });

  it('uses REACT_APP_API_URL when configured', () => {
    Object.assign(process.env, { REACT_APP_API_URL: 'http://127.0.0.1:4100/' });
    const result = createIconFinderSearchUrl({
      query: 'dog',
      offset: 5,
      count: 20,
    });
    expect(result).toBe(
      'http://127.0.0.1:4100/api/iconfinder/search?query=dog&offset=5&count=20',
    );
  });

  it('fails closed when an empty base string is explicitly passed', () => {
    expect(() =>
      createIconFinderSearchUrl({ query: 'cat', offset: 0, count: 1 }, ''),
    ).toThrow('iconfinder_search_unconfigured');
  });
});
