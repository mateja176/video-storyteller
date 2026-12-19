import { MediaItem, MediaKind, User } from 'models';
import { StoryWithId } from 'pages/Canvas/CanvasContext';
import { authService } from '../auth';
import { env } from '../env';

export interface GenerationInput {
  requestId: string;
  prompt: string;
  style: string;
  transparent: boolean;
  referenceAssetId?: string;
}

export interface MediaUrlMap {
  [ref: string]: string;
}

export interface ApiError extends Error {
  status: number;
  code: string;
}

export interface MeResponse {
  user: User;
}

export interface StoriesResponse {
  stories: StoryWithId[];
  mediaUrls: MediaUrlMap;
}

export interface StoryResponse {
  story: StoryWithId;
  mediaUrls: MediaUrlMap;
}

export type PatchStoryInput = Partial<Omit<StoryWithId, 'id' | 'authorId'>>;

export interface CreateUploadUrlInput {
  kind: MediaKind;
  filename: string;
  contentType: string;
  size: number;
  width?: number;
  height?: number;
}

export interface CreateUploadUrlResponse {
  assetId: string;
  kind: MediaKind;
  mediaRef: string;
  uploadUrl: string;
  method: 'PUT';
  requiredHeaders: {
    'Content-Type': string;
    'Content-Length': string;
    [key: string]: string;
  };
  expiresAt: string;
}

export interface CompleteUploadInput {
  kind: MediaKind;
  assetId: string;
}

export interface CompleteUploadResponse {
  item: MediaItem;
}

export interface ListMediaResponse {
  items: MediaItem[];
}

export interface RefreshStoryMediaUrlResponse {
  url: string;
  expiresAt: string;
}

export interface BinaryUploadOptions {
  url: string;
  body: Blob;
  requiredHeaders: { [key: string]: string };
  onProgress?: (percentage: number) => void;
}

export interface ApiClientConfig {
  baseUrl?: string;
  getToken?: () => string | null;
  fetchImpl?: typeof fetch;
}

const createApiError = (
  status: number,
  code: string,
  message: string,
): ApiError => Object.assign(new Error(message), { status, code });

export const isApiError = (value: unknown): value is ApiError =>
  value instanceof Error &&
  typeof (value as ApiError).status === 'number' &&
  typeof (value as ApiError).code === 'string';

export const dataUrlToBlob = (dataUrl: string): Blob => {
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex < 0) {
    throw new Error('Invalid data URL.');
  }
  const header = dataUrl.slice(0, commaIndex);
  const encoded = dataUrl.slice(commaIndex + 1);
  const mimeMatch = /^data:([^;,]+)/i.exec(header);
  const contentType = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
  const isBase64 = /;base64$/i.test(header);
  const binary = isBase64 ? atob(encoded) : decodeURIComponent(encoded);
  const bytes = Uint8Array.from(
    binary.split('').map((char) => char.charCodeAt(0)),
  );
  return new Blob([bytes], { type: contentType });
};

export const uploadBinaryWithProgress = ({
  url,
  body,
  requiredHeaders,
  onProgress,
}: BinaryUploadOptions): Promise<void> =>
  new Promise((resolve, reject) => {
    const expectedLength = requiredHeaders['Content-Length'];
    if (expectedLength !== undefined && Number(expectedLength) !== body.size) {
      reject(
        new Error('Upload body size does not match signed Content-Length.'),
      );
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);

    Object.entries(requiredHeaders).forEach(([headerName, headerValue]) => {
      if (headerName.toLowerCase() !== 'content-length') {
        xhr.setRequestHeader(headerName, headerValue);
      }
    });

    if (onProgress && xhr.upload) {
      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable && event.total > 0) {
          onProgress(Math.round((event.loaded / event.total) * 100));
        }
      });
    }

    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        if (onProgress) {
          onProgress(100);
        }
        resolve();
      } else {
        reject(new Error(`Upload failed with status ${xhr.status}.`));
      }
    });

    xhr.addEventListener('error', () => {
      reject(new Error('Network error while uploading media.'));
    });

    xhr.addEventListener('abort', () => {
      reject(new Error('Media upload was aborted.'));
    });

    xhr.send(body);
  });

export const createApiClient = (config: ApiClientConfig = {}) => {
  const baseUrl = (config.baseUrl !== undefined
    ? config.baseUrl
    : env.apiUrl
  ).replace(/\/+$/, '');
  const getToken = config.getToken || (() => authService.getBearerToken());
  const fetchImpl =
    config.fetchImpl ||
    ((input: RequestInfo, init?: RequestInit) => window.fetch(input, init));

  const request = async <T>(
    path: string,
    options: {
      method?: string;
      authenticated?: boolean;
      body?: unknown;
    } = {},
  ): Promise<T> => {
    const { method = 'GET', authenticated = true, body } = options;

    const token = authenticated ? getToken() : null;
    if (authenticated && !token) {
      throw createApiError(401, 'unauthorized', 'Authentication required.');
    }
    const headers: { [key: string]: string } = {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };

    const url = `${baseUrl}${path}`;
    const response = await fetchImpl(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
      const errorPayload = await response.json().catch(() => null);
      const code =
        errorPayload && typeof errorPayload.error === 'string'
          ? errorPayload.error
          : 'request_failed';
      const message =
        errorPayload && typeof errorPayload.message === 'string'
          ? errorPayload.message
          : response.statusText ||
            `Request failed with status ${response.status}`;
      throw createApiError(response.status, code, message);
    }

    if (response.status === 204) {
      return (undefined as unknown) as T;
    }

    return response.json() as Promise<T>;
  };

  return {
    getMe: () => request<MeResponse>('/api/me'),

    listStories: () => request<StoriesResponse>('/api/stories'),

    getStory: (id: string) =>
      request<StoryResponse>(`/api/stories/${encodeURIComponent(id)}`),

    getPublicStory: (id: string) =>
      request<StoryResponse>(`/api/public/stories/${encodeURIComponent(id)}`, {
        authenticated: false,
      }),

    putStory: (story: StoryWithId) =>
      request<StoryResponse>(`/api/stories/${encodeURIComponent(story.id)}`, {
        method: 'PUT',
        body: story,
      }),

    patchStory: (id: string, patch: PatchStoryInput) => {
      const safePatch = Object.entries(patch).reduce<{
        [key: string]: unknown;
      }>(
        (acc, [key, value]) =>
          key === 'id' || key === 'authorId' || value === undefined
            ? acc
            : { ...acc, [key]: value },
        {},
      );
      return request<StoryResponse>(`/api/stories/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: safePatch,
      });
    },

    deleteStory: (id: string) =>
      request<void>(`/api/stories/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),

    createUploadUrl: (input: CreateUploadUrlInput) =>
      request<CreateUploadUrlResponse>('/api/media/upload-url', {
        method: 'POST',
        body: input,
      }),

    completeUpload: (input: CompleteUploadInput) =>
      request<CompleteUploadResponse>('/api/media/complete', {
        method: 'POST',
        body: input,
      }),

    listMedia: (kind: MediaKind) =>
      request<ListMediaResponse>(`/api/media?kind=${encodeURIComponent(kind)}`),

    deleteMedia: (kind: MediaKind, id: string) =>
      request<void>(`/api/media/${kind}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),

    refreshStoryMediaUrl: (storyId: string, kind: MediaKind, id: string) =>
      request<RefreshStoryMediaUrlResponse>(
        `/api/stories/${encodeURIComponent(
          storyId,
        )}/media/${kind}/${encodeURIComponent(id)}`,
      ),

    generationConfig: () =>
      request<{ enabled: boolean }>('/api/image-generation'),
    generateImage: (body: GenerationInput) =>
      request<{ jobId: string }>('/api/image-generation', {
        method: 'POST',
        body,
      }),
    imageJob: (id: string) =>
      request<{
        status: 'queued' | 'running' | 'completed' | 'failed';
        item?: MediaItem;
      }>('/api/image-generation/' + encodeURIComponent(id)),
  };
};

export const api = createApiClient();
