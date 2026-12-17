import { initialStoryState } from 'pages/Canvas/CanvasContext';
import {
  createApiClient,
  dataUrlToBlob,
  isApiError,
  uploadBinaryWithProgress,
} from './api';

const jsonResponse = (status: number, body?: unknown): Response =>
  (({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: async () => body,
  } as unknown) as Response);

describe('api client', () => {
  it('attaches Bearer token on authenticated endpoints and omits it on getPublicStory', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, {
          stories: [],
          mediaUrls: {},
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          story: { ...initialStoryState, id: 'pub-1', isPublic: true },
          mediaUrls: { 'media://image/1': '/api/public/stories/pub-1/media/image/1' },
        }),
      );

    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:4100',
      getToken: () => 'bearer-jwt-123',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await client.listStories();
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:4100/api/stories',
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: 'Bearer bearer-jwt-123' },
      }),
    );

    await client.getPublicStory('pub-1');
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:4100/api/public/stories/pub-1',
      expect.objectContaining({
        method: 'GET',
        headers: {},
      }),
    );
  });

  it('rejects authenticated calls with 401 when no token exists', async () => {
    const fetchImpl = jest.fn();
    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:4100',
      getToken: () => null,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(client.getMe()).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('parses canonical { error, message } error envelopes into ApiError', async () => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(
      jsonResponse(413, {
        error: 'payload_too_large',
        message: 'Story exceeds 350 KiB limit.',
      }),
    );

    const client = createApiClient({
      baseUrl: '',
      getToken: () => 'jwt',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const caught = await client
      .putStory({ ...initialStoryState, id: 'big-story' })
      .catch(err => err);

    expect(isApiError(caught)).toBe(true);
    expect(caught.status).toBe(413);
    expect(caught.code).toBe('payload_too_large');
    expect(caught.message).toBe('Story exceeds 350 KiB limit.');
  });

  it('strips id and authorId defensively from patchStory bodies', async () => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(
      jsonResponse(200, {
        story: { ...initialStoryState, id: 's-1', name: 'Renamed' },
        mediaUrls: {},
      }),
    );
    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:4100',
      getToken: () => 'jwt',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await client.patchStory('s-1', ({
      id: 's-1',
      authorId: 'attacker',
      name: 'Renamed',
      isPublic: true,
    } as unknown) as { name: string; isPublic: boolean });

    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:4100/api/stories/s-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ name: 'Renamed', isPublic: true }),
      }),
    );
  });

  it('decodes base64 data URLs into Blobs with exact MIME type and byte size', () => {
    const blob = dataUrlToBlob('data:image/png;base64,SGVsbG8=');
    expect(blob.type).toBe('image/png');
    expect(blob.size).toBe(5);
  });

  it('fails fast when uploadBinaryWithProgress body size mismatches required Content-Length', async () => {
    const blob = new Blob(['abc'], { type: 'audio/wav' });
    await expect(
      uploadBinaryWithProgress({
        url: 'https://upload.example.test/obj',
        body: blob,
        requiredHeaders: {
          'Content-Type': 'audio/wav',
          'Content-Length': '999',
        },
      }),
    ).rejects.toThrow(/Content-Length/i);
  });
});
