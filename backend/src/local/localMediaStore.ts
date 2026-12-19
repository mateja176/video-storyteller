import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Hono } from 'hono';
import {
  formatMediaRef,
  MEDIA_LIMITS,
  type MediaItem,
  type MediaKind,
} from '../contract.ts';
import { DEFAULT_LOCAL_ALLOWED_ORIGINS, jsonError } from '../http.ts';
import type {
  CompleteUploadResult,
  MediaOwnershipStatus,
  MediaStore,
  SignedDownloadUrl,
  UploadGrant,
} from '../ports.ts';

const DEFAULT_PENDING_TTL_MS = 60 * 60 * 1000;

interface LocalMediaRecord {
  id: string;
  ownerId: string;
  kind: MediaKind;
  name: string;
  contentType: string;
  size: number;
  width?: number;
  height?: number;
  status: 'pending' | 'ready';
  pendingExpiresAtMs?: number;
  createdAt: string;
  updatedAt: string;
}

interface StoredBlobMeta {
  filePath: string;
  contentType: string;
  size: number;
  etag: string;
}

interface UploadTokenPayload {
  op: 'put';
  ownerId: string;
  kind: MediaKind;
  assetId: string;
  contentType: string;
  contentLength: number;
  expMs: number;
}

interface DownloadTokenPayload {
  op: 'get';
  ownerId: string;
  kind: MediaKind;
  assetId: string;
  expMs: number;
}

type MediaTokenPayload = UploadTokenPayload | DownloadTokenPayload;

export interface LocalMediaStoreOptions {
  baseUrl?: string | (() => string);
  rootDir?: string;
  signingSecret?: Buffer | string;
  now?: () => number;
  pendingTtlMs?: number;
}

function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number,
): { ok: true; start: number; end: number } | { ok: false } {
  const trimmed = rangeHeader.trim();
  if (!trimmed.startsWith('bytes=')) {
    return { ok: false };
  }
  const spec = trimmed.slice('bytes='.length).trim();
  if (spec.length === 0 || spec.includes(',') || totalSize <= 0) {
    return { ok: false };
  }
  const dashIndex = spec.indexOf('-');
  if (dashIndex === -1) {
    return { ok: false };
  }
  const rawStart = spec.slice(0, dashIndex).trim();
  const rawEnd = spec.slice(dashIndex + 1).trim();

  if (rawStart === '' && rawEnd === '') {
    return { ok: false };
  }

  if (rawStart === '') {
    if (!/^\d+$/.test(rawEnd)) {
      return { ok: false };
    }
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { ok: false };
    }
    const start = Math.max(0, totalSize - suffixLength);
    return { ok: true, start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(rawStart)) {
    return { ok: false };
  }
  const start = Number.parseInt(rawStart, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { ok: false };
  }

  if (rawEnd === '') {
    return { ok: true, start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(rawEnd)) {
    return { ok: false };
  }
  const parsedEnd = Number.parseInt(rawEnd, 10);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
    return { ok: false };
  }

  return { ok: true, start, end: Math.min(parsedEnd, totalSize - 1) };
}

function readFileSlice(filePath: string, start: number, end: number): Buffer {
  const length = end - start + 1;
  const buffer = Buffer.alloc(length);
  const fd = openSync(filePath, 'r');
  try {
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, start + offset);
      if (read <= 0) {
        break;
      }
      offset += read;
    }
    return offset === length ? buffer : buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function applyLocalMediaCors(headers: Headers, origin: string): void {
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Methods', 'PUT, GET, HEAD, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    'Content-Type, Content-Length, Range',
  );
  headers.set(
    'Access-Control-Expose-Headers',
    'ETag, Accept-Ranges, Content-Range, Content-Length',
  );
  headers.set('Access-Control-Max-Age', '600');
}

export class LocalMediaStore implements MediaStore {
  readonly rootDir: string;
  private readonly ownsRootDir: boolean;
  private readonly secret: Buffer;
  private readonly now: () => number;
  private readonly pendingTtlMs: number;
  private baseUrlProvider: () => string;

  private readonly records = new Map<string, LocalMediaRecord>();
  private readonly assetOwners = new Map<string, string>();
  private readonly blobs = new Map<string, StoredBlobMeta>();

  constructor(options: LocalMediaStoreOptions = {}) {
    if (options.rootDir) {
      this.rootDir = options.rootDir;
      this.ownsRootDir = false;
      mkdirSync(this.rootDir, { recursive: true });
    } else {
      this.rootDir = mkdtempSync(
        path.join(os.tmpdir(), 'video-storyteller-media-'),
      );
      this.ownsRootDir = true;
    }

    this.secret = options.signingSecret
      ? Buffer.isBuffer(options.signingSecret)
        ? options.signingSecret
        : Buffer.from(options.signingSecret, 'utf8')
      : randomBytes(32);

    this.now = options.now ?? (() => Date.now());
    this.pendingTtlMs = options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;

    if (typeof options.baseUrl === 'function') {
      this.baseUrlProvider = options.baseUrl;
    } else if (typeof options.baseUrl === 'string') {
      const fixed = options.baseUrl;
      this.baseUrlProvider = () => fixed;
    } else {
      this.baseUrlProvider = () => 'http://127.0.0.1';
    }
  }

  setBaseUrl(url: string): void {
    const normalized = url.replace(/\/+$/, '');
    this.baseUrlProvider = () => normalized;
  }

  private getBaseUrl(): string {
    return this.baseUrlProvider().replace(/\/+$/, '');
  }

  private recordKey(ownerId: string, kind: MediaKind, assetId: string): string {
    return `${ownerId}#${kind}#${assetId}`;
  }

  private assetOwnerKey(kind: MediaKind, assetId: string): string {
    return `${kind}#${assetId}`;
  }

  private blobKey(ownerId: string, kind: MediaKind, assetId: string): string {
    return `${ownerId}/${kind}/${assetId}`;
  }

  private blobPath(ownerId: string, kind: MediaKind, assetId: string): string {
    const ownerHash = createHash('sha256')
      .update(ownerId)
      .digest('hex')
      .slice(0, 32);
    return path.join(this.rootDir, ownerHash, kind, path.basename(assetId));
  }

  private signToken(payload: MediaTokenPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString(
      'base64url',
    );
    const sig = createHmac('sha256', this.secret)
      .update(encoded)
      .digest('base64url');
    return `${encoded}.${sig}`;
  }

  private verifyToken(token: string): MediaTokenPayload | null {
    const parts = token.split('.');
    if (parts.length !== 2) {
      return null;
    }
    const [encoded, providedSig] = parts;
    if (!encoded || !providedSig) {
      return null;
    }
    const expectedSig = createHmac('sha256', this.secret)
      .update(encoded)
      .digest();
    let actualSig: Buffer;
    try {
      actualSig = Buffer.from(providedSig, 'base64url');
    } catch {
      return null;
    }
    if (
      actualSig.length !== expectedSig.length ||
      !timingSafeEqual(actualSig, expectedSig)
    ) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      return null;
    }

    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const payload = parsed as MediaTokenPayload;
    if (typeof payload.expMs !== 'number' || payload.expMs <= this.now()) {
      return null;
    }
    return payload;
  }

  private pruneIfExpired(
    ownerId: string,
    kind: MediaKind,
    assetId: string,
  ): LocalMediaRecord | null {
    const key = this.recordKey(ownerId, kind, assetId);
    const record = this.records.get(key);
    if (!record) {
      return null;
    }
    if (
      record.status === 'pending' &&
      record.pendingExpiresAtMs !== undefined &&
      record.pendingExpiresAtMs <= this.now()
    ) {
      this.records.delete(key);
      if (this.assetOwners.get(this.assetOwnerKey(kind, assetId)) === ownerId) {
        this.assetOwners.delete(this.assetOwnerKey(kind, assetId));
      }
      return null;
    }
    return record;
  }

  private removeBlob(ownerId: string, kind: MediaKind, assetId: string): void {
    const key = this.blobKey(ownerId, kind, assetId);
    const meta = this.blobs.get(key);
    this.blobs.delete(key);
    if (meta && existsSync(meta.filePath)) {
      try {
        unlinkSync(meta.filePath);
      } catch {
        // Ignore cleanup races.
      }
    }
  }

  private toMediaItem(
    record: LocalMediaRecord,
    downloadUrl: string,
  ): MediaItem {
    const item: MediaItem = {
      id: record.id,
      kind: record.kind,
      name: record.name,
      contentType: record.contentType,
      size: record.size,
      mediaRef: formatMediaRef(record.kind, record.id),
      downloadUrl,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
    if (record.kind === 'image') {
      if (record.width !== undefined) {
        item.width = record.width;
      }
      if (record.height !== undefined) {
        item.height = record.height;
      }
    }
    return item;
  }

  async createPendingUpload(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
    filename: string;
    contentType: string;
    size: number;
    width?: number;
    height?: number;
    uploadUrlTtlSeconds: number;
    nowIso: string;
  }): Promise<UploadGrant> {
    const nowMs = this.now();
    const record: LocalMediaRecord = {
      id: params.assetId,
      ownerId: params.ownerId,
      kind: params.kind,
      name: params.filename,
      contentType: params.contentType,
      size: params.size,
      width: params.width,
      height: params.height,
      status: 'pending',
      pendingExpiresAtMs: nowMs + this.pendingTtlMs,
      createdAt: params.nowIso,
      updatedAt: params.nowIso,
    };

    this.records.set(
      this.recordKey(params.ownerId, params.kind, params.assetId),
      record,
    );
    this.assetOwners.set(
      this.assetOwnerKey(params.kind, params.assetId),
      params.ownerId,
    );

    const expMs = nowMs + params.uploadUrlTtlSeconds * 1000;
    const token = this.signToken({
      op: 'put',
      ownerId: params.ownerId,
      kind: params.kind,
      assetId: params.assetId,
      contentType: params.contentType,
      contentLength: params.size,
      expMs,
    });

    return {
      assetId: params.assetId,
      kind: params.kind,
      mediaRef: formatMediaRef(params.kind, params.assetId),
      uploadUrl: `${this.getBaseUrl()}/_local/media/upload/${token}`,
      method: 'PUT',
      requiredHeaders: {
        'Content-Type': params.contentType,
        'Content-Length': String(params.size),
      },
      expiresAt: new Date(expMs).toISOString(),
    };
  }

  async completeUpload(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
    downloadUrlTtlSeconds: number;
    nowIso: string;
  }): Promise<CompleteUploadResult> {
    const record = this.pruneIfExpired(
      params.ownerId,
      params.kind,
      params.assetId,
    );
    if (!record) {
      return { status: 'not_found' };
    }

    const blob = this.blobs.get(
      this.blobKey(params.ownerId, params.kind, params.assetId),
    );
    if (!blob || !existsSync(blob.filePath)) {
      return { status: 'not_found' };
    }

    const limits = MEDIA_LIMITS[params.kind];
    if (blob.size <= 0) {
      this.removeBlob(params.ownerId, params.kind, params.assetId);
      return {
        status: 'invalid_object',
        reason: 'Uploaded media object is empty.',
      };
    }
    if (blob.size > limits.maxBytes) {
      this.removeBlob(params.ownerId, params.kind, params.assetId);
      return {
        status: 'payload_too_large',
        reason: `Uploaded media exceeds ${limits.maxBytes} byte limit for ${params.kind}.`,
      };
    }
    if (!limits.mimeRegex.test(blob.contentType.trim().toLowerCase())) {
      this.removeBlob(params.ownerId, params.kind, params.assetId);
      return {
        status: 'invalid_object',
        reason: `Uploaded media contentType is invalid for ${params.kind}.`,
      };
    }

    record.status = 'ready';
    record.pendingExpiresAtMs = undefined;
    record.size = blob.size;
    record.contentType = blob.contentType.trim().toLowerCase();
    record.updatedAt = params.nowIso;

    const signed = await this.createDownloadUrl({
      ownerId: params.ownerId,
      kind: params.kind,
      assetId: params.assetId,
      ttlSeconds: params.downloadUrlTtlSeconds,
    });

    return {
      status: 'completed',
      item: this.toMediaItem(record, signed.url),
    };
  }

  async readyImage(ownerId: string, assetId: string, ttlSeconds: number) {
    const record = this.records.get(this.recordKey(ownerId, 'image', assetId));
    if (!record || record.status !== 'ready') return;
    const signed = await this.createDownloadUrl({
      ownerId,
      kind: 'image',
      assetId,
      ttlSeconds,
    });
    return this.toMediaItem(record, signed.url);
  }

  async listReady(params: {
    ownerId: string;
    kind: MediaKind;
    downloadUrlTtlSeconds: number;
  }): Promise<MediaItem[]> {
    const ready: LocalMediaRecord[] = [];
    for (const record of this.records.values()) {
      if (
        record.ownerId === params.ownerId &&
        record.kind === params.kind &&
        record.status === 'ready'
      ) {
        ready.push(record);
      }
    }

    ready.sort((a, b) => {
      const aKey = `${a.updatedAt}#${a.id}`;
      const bKey = `${b.updatedAt}#${b.id}`;
      if (aKey === bKey) {
        return 0;
      }
      return aKey < bKey ? 1 : -1;
    });

    const items: MediaItem[] = [];
    for (const record of ready) {
      const signed = await this.createDownloadUrl({
        ownerId: record.ownerId,
        kind: record.kind,
        assetId: record.id,
        ttlSeconds: params.downloadUrlTtlSeconds,
      });
      items.push(this.toMediaItem(record, signed.url));
    }
    return items;
  }

  async deleteOwned(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
  }): Promise<boolean> {
    const key = this.recordKey(params.ownerId, params.kind, params.assetId);
    const existing = this.records.get(key);
    if (!existing) {
      return false;
    }
    this.records.delete(key);
    if (
      this.assetOwners.get(this.assetOwnerKey(params.kind, params.assetId)) ===
      params.ownerId
    ) {
      this.assetOwners.delete(this.assetOwnerKey(params.kind, params.assetId));
    }
    this.removeBlob(params.ownerId, params.kind, params.assetId);
    return true;
  }

  async getAssetAccessStatus(params: {
    requesterId: string;
    kind: MediaKind;
    assetId: string;
  }): Promise<MediaOwnershipStatus> {
    const owned = this.pruneIfExpired(
      params.requesterId,
      params.kind,
      params.assetId,
    );
    if (owned) {
      return owned.status === 'ready' ? 'ready' : 'pending';
    }
    const otherOwner = this.assetOwners.get(
      this.assetOwnerKey(params.kind, params.assetId),
    );
    if (otherOwner && otherOwner !== params.requesterId) {
      const otherRecord = this.pruneIfExpired(
        otherOwner,
        params.kind,
        params.assetId,
      );
      if (otherRecord) {
        return 'foreign';
      }
    }
    return 'not_found';
  }

  async createDownloadUrl(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
    ttlSeconds: number;
  }): Promise<SignedDownloadUrl> {
    const expMs = this.now() + params.ttlSeconds * 1000;
    const token = this.signToken({
      op: 'get',
      ownerId: params.ownerId,
      kind: params.kind,
      assetId: params.assetId,
      expMs,
    });
    return {
      url: `${this.getBaseUrl()}/_local/media/download/${token}`,
      expiresAt: new Date(expMs).toISOString(),
    };
  }

  writeBlobForTest(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
    contentType: string;
    data: Buffer;
    reportedSize?: number;
  }): void {
    const filePath = this.blobPath(params.ownerId, params.kind, params.assetId);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, params.data);
    const etag = `"${createHash('sha256').update(params.data).digest('hex').slice(0, 32)}"`;
    this.blobs.set(this.blobKey(params.ownerId, params.kind, params.assetId), {
      filePath,
      contentType: params.contentType,
      size: params.reportedSize ?? params.data.byteLength,
      etag,
    });
  }

  mountRoutes(
    app: Hono,
    options?: { allowedOrigins?: readonly string[] },
  ): void {
    const allowedOrigins = new Set(
      options?.allowedOrigins ?? DEFAULT_LOCAL_ALLOWED_ORIGINS,
    );

    app.use('/_local/media/*', async (c, next) => {
      const origin = c.req.header('origin');
      if (origin && !allowedOrigins.has(origin)) {
        return jsonError(c, 403, 'forbidden_origin', 'Origin is not allowed.');
      }
      if (c.req.method.toUpperCase() === 'OPTIONS') {
        const headers = new Headers({
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          Vary: 'Origin',
        });
        if (origin) {
          applyLocalMediaCors(headers, origin);
        }
        return new Response(null, { status: 204, headers });
      }
      await next();
      if (!c.res.headers.has('Cache-Control')) {
        c.res.headers.set('Cache-Control', 'no-store');
      }
      c.res.headers.set('X-Content-Type-Options', 'nosniff');
      c.res.headers.set('Vary', 'Origin');
      if (origin) {
        applyLocalMediaCors(c.res.headers, origin);
      }
    });

    app.put('/_local/media/upload/:token', async (c) => {
      const verified = this.verifyToken(c.req.param('token'));
      if (!verified || verified.op !== 'put') {
        return jsonError(
          c,
          403,
          'forbidden',
          'Upload URL is invalid or expired.',
        );
      }

      const rawContentType = c.req.header('content-type');
      const normalizedContentType = rawContentType?.split(';')[0]?.trim().toLowerCase();
      if (
        !normalizedContentType ||
        normalizedContentType !== verified.contentType.toLowerCase()
      ) {
        return jsonError(
          c,
          403,
          'forbidden',
          'Content-Type does not match signed upload URL.',
        );
      }

      const declaredLengthHeader = c.req.header('content-length');
      const limits = MEDIA_LIMITS[verified.kind];
      if (declaredLengthHeader !== undefined) {
        if (!/^\d+$/.test(declaredLengthHeader.trim())) {
          return jsonError(c, 400, 'invalid_request', 'Invalid Content-Length.');
        }
        const declaredLength = Number.parseInt(declaredLengthHeader.trim(), 10);
        if (declaredLength > limits.maxBytes) {
          return jsonError(
            c,
            413,
            'payload_too_large',
            `Upload exceeds ${limits.maxBytes} byte limit.`,
          );
        }
        if (declaredLength !== verified.contentLength) {
          return jsonError(
            c,
            403,
            'forbidden',
            'Content-Length does not match signed upload URL.',
          );
        }
      }

      const bodyBuffer = Buffer.from(await c.req.arrayBuffer());
      if (bodyBuffer.byteLength > limits.maxBytes) {
        return jsonError(
          c,
          413,
          'payload_too_large',
          `Upload exceeds ${limits.maxBytes} byte limit.`,
        );
      }
      if (
        bodyBuffer.byteLength <= 0 ||
        bodyBuffer.byteLength !== verified.contentLength
      ) {
        return jsonError(
          c,
          403,
          'forbidden',
          'Body length does not match signed upload URL.',
        );
      }

      const filePath = this.blobPath(
        verified.ownerId,
        verified.kind,
        verified.assetId,
      );
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, bodyBuffer);

      const etag = `"${createHash('sha256').update(bodyBuffer).digest('hex').slice(0, 32)}"`;
      this.blobs.set(
        this.blobKey(verified.ownerId, verified.kind, verified.assetId),
        {
          filePath,
          contentType: verified.contentType,
          size: bodyBuffer.byteLength,
          etag,
        },
      );

      return new Response(null, {
        status: 200,
        headers: {
          ETag: etag,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    });

    app.on(['GET', 'HEAD'], '/_local/media/download/:token', async (c) => {
      const verified = this.verifyToken(c.req.param('token'));
      if (!verified || verified.op !== 'get') {
        return jsonError(
          c,
          403,
          'forbidden',
          'Download URL is invalid or expired.',
        );
      }

      const blob = this.blobs.get(
        this.blobKey(verified.ownerId, verified.kind, verified.assetId),
      );
      if (!blob || !existsSync(blob.filePath)) {
        return jsonError(c, 404, 'not_found', 'Media object not found.');
      }

      const totalSize = statSync(blob.filePath).size;
      const isHead = c.req.method.toUpperCase() === 'HEAD';
      const rangeHeader = c.req.header('range');

      if (!rangeHeader) {
        const body = isHead ? null : new Uint8Array(readFileSync(blob.filePath));
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': blob.contentType,
            'Content-Length': String(totalSize),
            'Accept-Ranges': 'bytes',
            ETag: blob.etag,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      const parsedRange = parseSingleByteRange(rangeHeader, totalSize);
      if (!parsedRange.ok) {
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Range': `bytes */${totalSize}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      const { start, end } = parsedRange;
      const chunkLength = end - start + 1;
      const body = isHead
        ? null
        : new Uint8Array(readFileSlice(blob.filePath, start, end));

      return new Response(body, {
        status: 206,
        headers: {
          'Content-Type': blob.contentType,
          'Content-Range': `bytes ${start}-${end}/${totalSize}`,
          'Content-Length': String(chunkLength),
          'Accept-Ranges': 'bytes',
          ETag: blob.etag,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    });
  }

  cleanup(): void {
    this.records.clear();
    this.assetOwners.clear();
    this.blobs.clear();
    if (this.ownsRootDir && existsSync(this.rootDir)) {
      rmSync(this.rootDir, { recursive: true, force: true });
    }
  }
}
