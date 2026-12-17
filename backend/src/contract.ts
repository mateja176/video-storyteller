import { z } from 'zod';

export const MEDIA_LIMITS = {
  image: {
    maxBytes: 20 * 1024 * 1024,
    mimeRegex: /^image\/[a-z0-9][a-z0-9.+_-]*$/,
  },
  audio: {
    maxBytes: 50 * 1024 * 1024,
    mimeRegex: /^audio\/[a-z0-9][a-z0-9.+_-]*$/,
  },
} as const;

export const MAX_STORY_JSON_BYTES = 350 * 1024;
export const MAX_AUTH_HEADER_LENGTH = 8192;
export const DEFAULT_MEDIA_URL_TTL_SECONDS = 300;
export const MAX_MEDIA_URL_TTL_SECONDS = 900;
export const DEFAULT_PUBLIC_MEDIA_REDIRECT_TTL_SECONDS = 60;

export const RESOURCE_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;
export const STORY_ID_REGEX = RESOURCE_ID_REGEX;
export const MEDIA_REF_REGEX = /^media:\/\/(image|audio)\/([A-Za-z0-9_-]{1,128})$/;
export const MEDIA_KEY_REGEX = /^(image|audio)\/([A-Za-z0-9_-]{1,128})$/;

export const MediaKindSchema = z.enum(['image', 'audio']);
export type MediaKind = z.infer<typeof MediaKindSchema>;

export const UserSchema = z.object({
  uid: z.string().min(1),
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  phoneNumber: z.string().nullable(),
  photoURL: z.string().nullable(),
});
export type User = z.infer<typeof UserSchema>;

export function sanitizeUser(input: User): User {
  return {
    uid: input.uid,
    displayName: input.displayName ?? null,
    email: input.email ?? null,
    phoneNumber: input.phoneNumber ?? null,
    photoURL: input.photoURL ?? null,
  };
}

export const CanvasActionSchema = z.object({
  type: z.enum([
    'create',
    'delete',
    'update/move',
    'update/resize',
    'update/editText',
    'update/renameImage',
    'transform/set',
    'transform/scale/set',
    'transform/zoom/set',
    'transform/position/set',
    'audio/set',
  ]),
  payload: z.unknown(),
});
export type CanvasAction = z.infer<typeof CanvasActionSchema>;

export const StoryWithIdSchema = z.object({
  id: z.string().regex(RESOURCE_ID_REGEX),
  name: z.string().max(255),
  authorId: z.string().min(1),
  isPublic: z.boolean(),
  audioId: z.string().max(128),
  audioSrc: z.string().max(2048),
  durations: z.array(z.number().finite().min(0)),
  actions: z.array(CanvasActionSchema),
});
export type StoryWithId = z.infer<typeof StoryWithIdSchema>;

export const UpsertStoryInputSchema = z.object({
  id: z.string().regex(RESOURCE_ID_REGEX).optional(),
  authorId: z.string().min(1).optional(),
  name: z.string().max(255),
  isPublic: z.boolean().default(false),
  audioId: z.string().max(128).default(''),
  audioSrc: z.string().max(2048).default(''),
  durations: z.array(z.number().finite().min(0)).default([]),
  actions: z.array(CanvasActionSchema).default([]),
});
export type UpsertStoryInput = z.infer<typeof UpsertStoryInputSchema>;

export const PatchStoryInputSchema = z
  .object({
    name: z.string().max(255).optional(),
    isPublic: z.boolean().optional(),
    audioId: z.string().max(128).optional(),
    audioSrc: z.string().max(2048).optional(),
    durations: z.array(z.number().finite().min(0)).optional(),
    actions: z.array(CanvasActionSchema).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required.');
export type PatchStoryInput = z.infer<typeof PatchStoryInputSchema>;

export const CreateUploadUrlInputSchema = z.object({
  kind: MediaKindSchema,
  filename: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), 'Invalid filename'),
  contentType: z.string().min(1).max(255),
  size: z.number().int().min(0),
  width: z.number().int().min(1).max(16384).optional(),
  height: z.number().int().min(1).max(16384).optional(),
});
export type CreateUploadUrlInput = z.infer<typeof CreateUploadUrlInputSchema>;

export const CompleteUploadInputSchema = z.object({
  kind: MediaKindSchema,
  assetId: z.string().regex(RESOURCE_ID_REGEX),
});
export type CompleteUploadInput = z.infer<typeof CompleteUploadInputSchema>;

export const MediaItemSchema = z.object({
  id: z.string().regex(RESOURCE_ID_REGEX),
  kind: MediaKindSchema,
  name: z.string(),
  contentType: z.string(),
  size: z.number().int().nonnegative(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  mediaRef: z.string().regex(MEDIA_REF_REGEX),
  downloadUrl: z.string().url(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MediaItem = z.infer<typeof MediaItemSchema>;

export type ApiErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'forbidden'
  | 'forbidden_origin'
  | 'not_found'
  | 'method_not_allowed'
  | 'payload_too_large'
  | 'rate_limited'
  | 'upstream_error'
  | 'service_unavailable'
  | 'upstream_timeout';

export interface ApiErrorBody {
  error: ApiErrorCode;
  message: string;
}

export interface ParsedMediaRef {
  kind: MediaKind;
  assetId: string;
  key: string;
  ref: string;
}

export function formatMediaRef(kind: MediaKind, assetId: string): string {
  return `media://${kind}/${assetId}`;
}

export function parseMediaRef(value: string): ParsedMediaRef | null {
  const match = MEDIA_REF_REGEX.exec(value);
  if (!match) {
    return null;
  }
  const kind = match[1] as MediaKind;
  const assetId = match[2] as string;
  return {
    kind,
    assetId,
    key: `${kind}/${assetId}`,
    ref: value,
  };
}

export function parseMediaKey(
  value: string,
): { kind: MediaKind; assetId: string } | null {
  const match = MEDIA_KEY_REGEX.exec(value);
  if (!match) {
    return null;
  }
  return {
    kind: match[1] as MediaKind,
    assetId: match[2] as string,
  };
}

export interface OwnBucketUrlOptions {
  mediaBucketName?: string;
  ownMediaOrigins?: readonly string[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isS3Host(hostname: string): boolean {
  return (
    hostname === 's3.amazonaws.com' ||
    /^s3[.-][a-z0-9-]+\.amazonaws\.com$/.test(hostname)
  );
}

function isBucketVirtualHost(hostname: string, bucket: string): boolean {
  const escaped = escapeRegExp(bucket.toLowerCase());
  const pattern = new RegExp(
    `^${escaped}\\.s3(?:[.-][a-z0-9-]+)?\\.amazonaws\\.com$`,
  );
  return pattern.test(hostname);
}

export function containsOwnBucketUrl(
  value: string,
  options: OwnBucketUrlOptions = {},
): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return false;
  }

  const bucket = options.mediaBucketName?.trim();
  if (bucket) {
    const s3Prefix = `s3://${bucket.toLowerCase()}`;
    const lower = trimmed.toLowerCase();
    if (lower === s3Prefix || lower.startsWith(`${s3Prefix}/`)) {
      return true;
    }
  }

  if (
    trimmed.startsWith('/_local/media/') ||
    /^\/api\/(?:public\/)?stories\/[^/]+\/media\//.test(trimmed)
  ) {
    return true;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;

  if (pathname.startsWith('/_local/media/')) {
    return true;
  }

  if (bucket) {
    if (isBucketVirtualHost(hostname, bucket)) {
      return true;
    }
    if (
      isS3Host(hostname) &&
      (pathname === `/${bucket}` || pathname.startsWith(`/${bucket}/`))
    ) {
      return true;
    }
  }

  if (options.ownMediaOrigins && options.ownMediaOrigins.length > 0) {
    const allowedOrigins = new Set(
      options.ownMediaOrigins
        .map((origin) => origin.trim().replace(/\/+$/, ''))
        .filter((origin) => origin.length > 0),
    );
    if (
      allowedOrigins.has(parsed.origin) &&
      /^\/api\/(?:public\/)?stories\/[^/]+\/media\//.test(pathname)
    ) {
      return true;
    }
  }

  return false;
}

interface MediaFieldCandidate {
  value: string;
  expectedKind?: MediaKind;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectMediaFieldCandidates(
  story: Pick<StoryWithId, 'audioSrc' | 'actions'>,
): MediaFieldCandidate[] {
  const candidates: MediaFieldCandidate[] = [];

  if (typeof story.audioSrc === 'string' && story.audioSrc.length > 0) {
    candidates.push({ value: story.audioSrc, expectedKind: 'audio' });
  }

  for (const action of story.actions) {
    if (!isRecord(action.payload)) {
      continue;
    }

    if (action.type === 'create' || action.type === 'update/renameImage') {
      const inner = action.payload.payload;
      if (isRecord(inner) && isRecord(inner.block)) {
        const downloadUrl = inner.block.downloadUrl;
        if (typeof downloadUrl === 'string' && downloadUrl.length > 0) {
          const isImage =
            action.type === 'update/renameImage' ||
            action.payload.type === 'image';
          candidates.push({
            value: downloadUrl,
            expectedKind: isImage ? 'image' : undefined,
          });
        }
      }
      continue;
    }

    if (action.type === 'audio/set') {
      const directUrl = action.payload.downloadUrl;
      if (typeof directUrl === 'string' && directUrl.length > 0) {
        candidates.push({ value: directUrl, expectedKind: 'audio' });
      }
      const nested = action.payload.payload;
      if (
        isRecord(nested) &&
        typeof nested.downloadUrl === 'string' &&
        nested.downloadUrl.length > 0
      ) {
        candidates.push({ value: nested.downloadUrl, expectedKind: 'audio' });
      }
    }
  }

  return candidates;
}

export interface StoryMediaInspection {
  referencedMedia: string[];
  parsedRefs: ParsedMediaRef[];
  invalidMediaRefs: string[];
  ownBucketUrls: string[];
}

export function inspectStoryMedia(
  story: Pick<StoryWithId, 'audioSrc' | 'actions'>,
  ownBucketOptions: OwnBucketUrlOptions = {},
): StoryMediaInspection {
  const candidates = collectMediaFieldCandidates(story);
  const seenKeys = new Set<string>();
  const referencedMedia: string[] = [];
  const parsedRefs: ParsedMediaRef[] = [];
  const invalidMediaRefs: string[] = [];
  const ownBucketUrls: string[] = [];

  for (const candidate of candidates) {
    const raw = candidate.value.trim();
    if (raw.startsWith('media://')) {
      const parsed = parseMediaRef(raw);
      if (
        !parsed ||
        (candidate.expectedKind !== undefined &&
          parsed.kind !== candidate.expectedKind)
      ) {
        invalidMediaRefs.push(raw);
        continue;
      }
      if (!seenKeys.has(parsed.key)) {
        seenKeys.add(parsed.key);
        referencedMedia.push(parsed.key);
        parsedRefs.push(parsed);
      }
      continue;
    }

    if (containsOwnBucketUrl(raw, ownBucketOptions)) {
      ownBucketUrls.push(raw);
    }
  }

  return {
    referencedMedia,
    parsedRefs,
    invalidMediaRefs,
    ownBucketUrls,
  };
}

export function extractReferencedMedia(
  story: Pick<StoryWithId, 'audioSrc' | 'actions'>,
): string[] {
  return inspectStoryMedia(story).referencedMedia;
}
