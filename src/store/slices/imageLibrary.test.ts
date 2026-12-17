import { Icon } from 'models/iconFinder';
import {
  createFetchLibraryImages,
  imageLibrary,
  initialImageLibraryState,
} from './imageLibrary';

describe('imageLibrary state', () => {
  it('does not keep an IconFinder token', () => {
    expect(initialImageLibraryState).not.toHaveProperty('token');
    const next = imageLibrary(undefined, { type: 'unknown' });
    expect(next).not.toHaveProperty('token');
    expect(JSON.stringify(next)).not.toContain('access_token');
  });

  it('stores a safe retry range when a search fails', () => {
    const next = imageLibrary(
      initialImageLibraryState,
      createFetchLibraryImages.failure({ startIndex: 2, stopIndex: 3 }),
    );

    expect(next.images[2]).toEqual({ startIndex: 2, stopIndex: 3 });
    expect(next.images[3]).toEqual({ startIndex: 2, stopIndex: 3 });
    expect(JSON.stringify(next)).not.toContain('client_secret');
    expect(JSON.stringify(next)).not.toContain('Authorization');
  });

  it('keeps pagination results from a successful search', () => {
    const icon = { icon_id: 9 } as Icon;
    const next = imageLibrary(
      initialImageLibraryState,
      createFetchLibraryImages.success({
        icons: [icon],
        total_count: 40,
        startIndex: 4,
      }),
    );

    expect(next.total).toBe(40);
    expect(next.images[4]).toBe(icon);
  });
});
