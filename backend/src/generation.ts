import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { MEDIA_LIMITS, RESOURCE_ID_REGEX } from './contract.ts';
import { authenticateRequest, jsonError, readLimitedJsonBody } from './http.ts';
import type { AuthVerifier, MediaStore } from './ports.ts';

const input = z.strictObject({
  requestId: z.uuid(),
  prompt: z.string().trim().min(1).max(1000),
  style: z.enum(['storybook', 'watercolor', 'flat', 'realistic']),
  transparent: z.boolean(),
  referenceAssetId: z.string().regex(RESOURCE_ID_REGEX).optional(),
});
export type ImageInput = z.infer<typeof input>;
export type Job = {
  status: 'queued' | 'running' | 'completed' | 'failed';
  assetId?: string;
};
export interface Generation {
  submit(owner: string, data: ImageInput): Promise<Job | 'limit' | 'busy'>;
  get(owner: string, id: string): Promise<Job | undefined>;
}

export function registerGeneration(
  app: Hono,
  auth: AuthVerifier,
  media: MediaStore,
  service: Generation | undefined,
  ttlSeconds: number,
) {
  const path = '/api/image-generation';
  app.get(path, async (c) => {
    const user = await authenticateRequest(c, auth);
    return user.ok ? c.json({ enabled: !!service }) : user.response;
  });
  app.post(path, async (c) => {
    const user = await authenticateRequest(c, auth);
    if (!user.ok) return user.response;
    if (!service)
      return jsonError(
        c,
        503,
        'service_unavailable',
        'Generation is disabled.',
      );
    const raw = await readLimitedJsonBody(c, 8192);
    const parsed = input.safeParse(raw.ok ? raw.value : null);
    if (!parsed.success)
      return jsonError(c, 400, 'invalid_request', 'Invalid image request.');
    const { uid } = user.user;
    const { referenceAssetId, requestId } = parsed.data;
    if (
      referenceAssetId &&
      (await media.getAssetAccessStatus({
        requesterId: uid,
        kind: 'image',
        assetId: referenceAssetId,
      })) !== 'ready'
    )
      return jsonError(c, 404, 'not_found', 'Image not found.');
    const job = await service.submit(uid, parsed.data);
    if (job === 'busy') return jsonError(c, 409, 'service_unavailable', 'Another image is being generated.');
    if (job === 'limit')
      return jsonError(
        c,
        429,
        'rate_limited',
        'Daily generation limit reached.',
      );
    return c.json({ jobId: requestId, status: job.status }, 202);
  });
  app.get(path + '/:id', async (c) => {
    const user = await authenticateRequest(c, auth);
    if (!user.ok) return user.response;
    const jobId = c.req.param('id')!;
    const ownerId = user.user.uid;
    const job =
      z.uuid().safeParse(jobId).success && service
        ? await service.get(ownerId, jobId)
        : undefined;
    if (!job) return jsonError(c, 404, 'not_found', 'Job not found.');
    const item =
      job.status === 'completed' && job.assetId
        ? await media.readyImage(ownerId, job.assetId, ttlSeconds)
        : undefined;
    return c.json({
      jobId,
      status: job.status === 'completed' && !item ? 'failed' : job.status,
      item,
    });
  });
}

export async function saveImage(
  media: MediaStore,
  ownerId: string,
  bytes: Buffer,
) {
  if (
    bytes.length < 33 ||
    bytes.length > MEDIA_LIMITS.image.maxBytes ||
    bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a'
  )
    throw Error('Invalid PNG');
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20);
  if (!width || !height || width > 4096 || height > 4096)
    throw Error('Invalid dimensions');
  const assetId = randomUUID();
  const key = { ownerId, kind: 'image' as const, assetId };
  const grant = await media.createPendingUpload({
    ...key,
    filename: 'Illustration-' + assetId.slice(0, 8) + '.png',
    contentType: 'image/png',
    size: bytes.length,
    width,
    height,
    uploadUrlTtlSeconds: 300,
    nowIso: new Date().toISOString(),
  });
  const response = await fetch(grant.uploadUrl, {
    method: 'PUT',
    headers: grant.requiredHeaders,
    body: new Uint8Array(bytes),
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw Error('Image storage failed');
  const result = await media.completeUpload({
    ...key,
    downloadUrlTtlSeconds: 300,
    nowIso: new Date().toISOString(),
  });
  if (result.status !== 'completed') throw Error('Image completion failed');
  return assetId;
}
