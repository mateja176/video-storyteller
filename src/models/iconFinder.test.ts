import { createIconFinderSearchUrl } from './iconFinder';

describe('createIconFinderSearchUrl', () => {
  it('sends the user query, offset, and count without client-side filters', () => {
    const url = new URL(
      createIconFinderSearchUrl(
        {
          query: 'red cat&premium=true',
          offset: 20,
          count: 10,
        },
        'https://example.test/iconfinderSearch',
      ),
    );

    expect(url.origin + url.pathname).toBe(
      'https://example.test/iconfinderSearch',
    );
    expect(url.searchParams.get('query')).toBe('red cat&premium=true');
    expect(url.searchParams.get('premium')).toBeNull();
    expect(url.searchParams.get('license')).toBeNull();
    expect(url.searchParams.get('offset')).toBe('20');
    expect(url.searchParams.get('count')).toBe('10');
  });

  it('fails closed when the search endpoint is not configured', () => {
    expect(() =>
      createIconFinderSearchUrl({ query: 'cat', offset: 0, count: 1 }),
    ).toThrow('iconfinder_search_unconfigured');
  });
});
