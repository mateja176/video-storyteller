import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type HeadObjectCommandOutput,
  type S3Client,
} from '@aws-sdk/client-s3';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type GetCommandOutput,
  type QueryCommandOutput,
} from '@aws-sdk/lib-dynamodb';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  formatMediaRef,
  MEDIA_LIMITS,
  type MediaItem,
  type MediaKind,
} from '../contract.ts';
import type {
  CompleteUploadResult,
  MediaOwnershipStatus,
  MediaStore,
  SignedDownloadUrl,
  UploadGrant,
} from '../ports.ts';

export const MEDIA_SK = 'META';
export const MEDIA_GSI1_NAME = 'GSI1';
export const DEFAULT_PENDING_MEDIA_TTL_SECONDS = 3600;

export function mediaPk(kind: MediaKind, assetId: string): string {
  return `MEDIA#${kind}#${assetId}`;
}

export function userMediaGsi1Pk(ownerId: string, kind: MediaKind): string {
  return `USER#${ownerId}#MEDIA#${kind}`;
}

export function mediaGsi1Sk(updatedAtIso: string, assetId: string): string {
  return `${updatedAtIso}#${assetId}`;
}

export function mediaS3Key(
  ownerId: string,
  kind: MediaKind,
  assetId: string,
): string {
  return `media/${ownerId}/${kind}/${assetId}`;
}

export type DynamoMediaCommand =
  | GetCommand
  | PutCommand
  | UpdateCommand
  | DeleteCommand
  | QueryCommand;

export interface DynamoMediaClientLike {
  send(command: DynamoMediaCommand): Promise<unknown>;
}

export type S3MediaCommand =
  | HeadObjectCommand
  | DeleteObjectCommand
  | PutObjectCommand
  | GetObjectCommand;

export interface S3ClientLike {
  send(command: S3MediaCommand): Promise<unknown>;
}

export type S3PresignCommand = PutObjectCommand | GetObjectCommand;

export type PresignS3UrlFn = (
  client: S3ClientLike,
  command: S3PresignCommand,
  options: { expiresIn: number },
) => Promise<string>;

export interface S3MediaStoreOptions {
  tableName: string;
  bucketName: string;
  docClient: DynamoMediaClientLike;
  s3Client: S3ClientLike;
  presignUrl?: PresignS3UrlFn;
  now?: () => number;
  pendingTtlSeconds?: number;
}

interface DynamoMediaItem {
  PK: string;
  SK: string;
  GSI1PK: string;
  GSI1SK: string;
  entityType: 'MEDIA';
  id: string;
  ownerId: string;
  kind: MediaKind;
  name: string;
  contentType: string;
  size: number;
  width?: number;
  height?: number;
  status: 'pending' | 'ready';
  ttlEpoch?: number;
  createdAt: string;
  updatedAt: string;
}

function isConditionalCheckFailed(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const record = err as { name?: unknown; __type?: unknown };
  if (record.name === 'ConditionalCheckFailedException') {
    return true;
  }
  return (
    typeof record.__type === 'string' &&
    record.__type.endsWith('ConditionalCheckFailedException')
  );
}

function isS3NotFound(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const record = err as {
    name?: unknown;
    Code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  if (
    record.name === 'NotFound' ||
    record.name === 'NoSuchKey' ||
    record.Code === 'NotFound' ||
    record.Code === 'NoSuchKey'
  ) {
    return true;
  }
  return record.$metadata?.httpStatusCode === 404;
}

function parseMediaItemRecord(
  raw: Record<string, unknown>,
): DynamoMediaItem | null {
  const kind = raw.kind;
  if (kind !== 'image' && kind !== 'audio') {
    return null;
  }
  if (typeof raw.id !== 'string' || typeof raw.ownerId !== 'string') {
    return null;
  }
  const status = raw.status === 'ready' ? 'ready' : 'pending';
  return {
    PK: String(raw.PK ?? mediaPk(kind, raw.id)),
    SK: String(raw.SK ?? MEDIA_SK),
    GSI1PK: String(raw.GSI1PK ?? userMediaGsi1Pk(raw.ownerId, kind)),
    GSI1SK: String(raw.GSI1SK ?? ''),
    entityType: 'MEDIA',
    id: raw.id,
    ownerId: raw.ownerId,
    kind,
    name: typeof raw.name === 'string' ? raw.name : '',
    contentType: typeof raw.contentType === 'string' ? raw.contentType : '',
    size: typeof raw.size === 'number' ? raw.size : 0,
    width: typeof raw.width === 'number' ? raw.width : undefined,
    height: typeof raw.height === 'number' ? raw.height : undefined,
    status,
    ttlEpoch: typeof raw.ttlEpoch === 'number' ? raw.ttlEpoch : undefined,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

function toPublicMediaItem(
  record: DynamoMediaItem,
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

function defaultPresignS3Url(
  client: S3ClientLike,
  command: S3PresignCommand,
  options: { expiresIn: number },
): Promise<string> {
  return getSignedUrl(client as unknown as S3Client, command, options);
}

export class S3MediaStore implements MediaStore {
  private readonly tableName: string;
  private readonly bucketName: string;
  private readonly docClient: DynamoMediaClientLike;
  private readonly s3Client: S3ClientLike;
  private readonly presignUrl: PresignS3UrlFn;
  private readonly now: () => number;
  private readonly pendingTtlSeconds: number;

  constructor(options: S3MediaStoreOptions) {
    if (!options.tableName.trim()) {
      throw new Error('S3MediaStore requires a non-empty tableName.');
    }
    if (!options.bucketName.trim()) {
      throw new Error('S3MediaStore requires a non-empty bucketName.');
    }
    this.tableName = options.tableName;
    this.bucketName = options.bucketName;
    this.docClient = options.docClient;
    this.s3Client = options.s3Client;
    this.presignUrl = options.presignUrl ?? defaultPresignS3Url;
    this.now = options.now ?? (() => Date.now());
    this.pendingTtlSeconds =
      options.pendingTtlSeconds ?? DEFAULT_PENDING_MEDIA_TTL_SECONDS;
  }

  private isExpiredPending(record: DynamoMediaItem): boolean {
    if (record.status !== 'pending' || record.ttlEpoch === undefined) {
      return false;
    }
    return record.ttlEpoch <= Math.floor(this.now() / 1000);
  }

  private async deleteS3ObjectSafe(
    ownerId: string,
    kind: MediaKind,
    assetId: string,
  ): Promise<void> {
    await this.s3Client.send(
      new DeleteObjectCommand({
        Bucket: this.bucketName,
        Key: mediaS3Key(ownerId, kind, assetId),
      }),
    );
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
    const ttlEpoch = Math.floor(nowMs / 1000) + this.pendingTtlSeconds;

    const item: DynamoMediaItem = {
      PK: mediaPk(params.kind, params.assetId),
      SK: MEDIA_SK,
      GSI1PK: userMediaGsi1Pk(params.ownerId, params.kind),
      GSI1SK: mediaGsi1Sk(params.nowIso, params.assetId),
      entityType: 'MEDIA',
      id: params.assetId,
      ownerId: params.ownerId,
      kind: params.kind,
      name: params.filename,
      contentType: params.contentType,
      size: params.size,
      status: 'pending',
      ttlEpoch,
      createdAt: params.nowIso,
      updatedAt: params.nowIso,
    };

    if (params.kind === 'image') {
      if (params.width !== undefined) {
        item.width = params.width;
      }
      if (params.height !== undefined) {
        item.height = params.height;
      }
    }

    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: item,
        ConditionExpression: 'attribute_not_exists(PK)',
      }),
    );

    const putCommand = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: mediaS3Key(params.ownerId, params.kind, params.assetId),
      ContentType: params.contentType,
      ContentLength: params.size,
    });
    const uploadUrl = await this.presignUrl(this.s3Client, putCommand, {
      expiresIn: params.uploadUrlTtlSeconds,
    });

    const expiresAt = new Date(
      nowMs + params.uploadUrlTtlSeconds * 1000,
    ).toISOString();

    return {
      assetId: params.assetId,
      kind: params.kind,
      mediaRef: formatMediaRef(params.kind, params.assetId),
      uploadUrl,
      method: 'PUT',
      requiredHeaders: {
        'Content-Type': params.contentType,
        'Content-Length': String(params.size),
      },
      expiresAt,
    };
  }

  async completeUpload(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
    downloadUrlTtlSeconds: number;
    nowIso: string;
  }): Promise<CompleteUploadResult> {
    const getOutput = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          PK: mediaPk(params.kind, params.assetId),
          SK: MEDIA_SK,
        },
      }),
    )) as GetCommandOutput;

    if (!getOutput.Item) {
      return { status: 'not_found' };
    }
    const record = parseMediaItemRecord(
      getOutput.Item as Record<string, unknown>,
    );
    if (
      !record ||
      record.ownerId !== params.ownerId ||
      this.isExpiredPending(record)
    ) {
      return { status: 'not_found' };
    }

    let head: HeadObjectCommandOutput;
    try {
      head = (await this.s3Client.send(
        new HeadObjectCommand({
          Bucket: this.bucketName,
          Key: mediaS3Key(params.ownerId, params.kind, params.assetId),
        }),
      )) as HeadObjectCommandOutput;
    } catch (err) {
      if (isS3NotFound(err)) {
        return { status: 'not_found' };
      }
      throw err;
    }

    const limits = MEDIA_LIMITS[params.kind];
    const actualLength = head.ContentLength;
    if (
      typeof actualLength !== 'number' ||
      !Number.isFinite(actualLength) ||
      actualLength <= 0
    ) {
      await this.deleteS3ObjectSafe(
        params.ownerId,
        params.kind,
        params.assetId,
      );
      return {
        status: 'invalid_object',
        reason: 'Uploaded media object is empty.',
      };
    }

    if (actualLength > limits.maxBytes) {
      await this.deleteS3ObjectSafe(
        params.ownerId,
        params.kind,
        params.assetId,
      );
      return {
        status: 'payload_too_large',
        reason: `Uploaded media exceeds ${limits.maxBytes} byte limit for ${params.kind}.`,
      };
    }

    if (actualLength !== record.size) {
      await this.deleteS3ObjectSafe(
        params.ownerId,
        params.kind,
        params.assetId,
      );
      return {
        status: 'invalid_object',
        reason: 'Uploaded media size does not match upload grant.',
      };
    }

    const actualContentType =
      (head.ContentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!limits.mimeRegex.test(actualContentType)) {
      await this.deleteS3ObjectSafe(
        params.ownerId,
        params.kind,
        params.assetId,
      );
      return {
        status: 'invalid_object',
        reason: `Uploaded media contentType is invalid for ${params.kind}.`,
      };
    }

    try {
      await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: {
            PK: mediaPk(params.kind, params.assetId),
            SK: MEDIA_SK,
          },
          ConditionExpression: 'attribute_exists(PK) AND ownerId = :ownerId',
          UpdateExpression:
            'SET #status = :ready, #size = :size, contentType = :contentType, updatedAt = :updatedAt, GSI1SK = :gsi1sk REMOVE ttlEpoch',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#size': 'size',
          },
          ExpressionAttributeValues: {
            ':ownerId': params.ownerId,
            ':ready': 'ready',
            ':size': actualLength,
            ':contentType': actualContentType,
            ':updatedAt': params.nowIso,
            ':gsi1sk': mediaGsi1Sk(params.nowIso, params.assetId),
          },
        }),
      );
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        return { status: 'not_found' };
      }
      throw err;
    }

    const readyRecord: DynamoMediaItem = {
      ...record,
      status: 'ready',
      ttlEpoch: undefined,
      size: actualLength,
      contentType: actualContentType,
      updatedAt: params.nowIso,
      GSI1SK: mediaGsi1Sk(params.nowIso, params.assetId),
    };

    const signed = await this.createDownloadUrl({
      ownerId: params.ownerId,
      kind: params.kind,
      assetId: params.assetId,
      ttlSeconds: params.downloadUrlTtlSeconds,
    });

    return {
      status: 'completed',
      item: toPublicMediaItem(readyRecord, signed.url),
    };
  }

  async listReady(params: {
    ownerId: string;
    kind: MediaKind;
    downloadUrlTtlSeconds: number;
  }): Promise<MediaItem[]> {
    const readyRecords: DynamoMediaItem[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const output = (await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: MEDIA_GSI1_NAME,
          KeyConditionExpression: 'GSI1PK = :gsi1pk',
          FilterExpression: '#status = :ready',
          ExpressionAttributeNames: {
            '#status': 'status',
          },
          ExpressionAttributeValues: {
            ':gsi1pk': userMediaGsi1Pk(params.ownerId, params.kind),
            ':ready': 'ready',
          },
          ScanIndexForward: false,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      )) as QueryCommandOutput;

      if (Array.isArray(output.Items)) {
        for (const rawItem of output.Items) {
          const parsed = parseMediaItemRecord(
            rawItem as Record<string, unknown>,
          );
          if (parsed && parsed.status === 'ready') {
            readyRecords.push(parsed);
          }
        }
      }
      exclusiveStartKey = output.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined;
    } while (exclusiveStartKey !== undefined);

    return Promise.all(
      readyRecords.map(async (record) => {
        const signed = await this.createDownloadUrl({
          ownerId: record.ownerId,
          kind: record.kind,
          assetId: record.id,
          ttlSeconds: params.downloadUrlTtlSeconds,
        });
        return toPublicMediaItem(record, signed.url);
      }),
    );
  }

  async deleteOwned(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
  }): Promise<boolean> {
    try {
      await this.docClient.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: {
            PK: mediaPk(params.kind, params.assetId),
            SK: MEDIA_SK,
          },
          ConditionExpression: 'attribute_exists(PK) AND ownerId = :ownerId',
          ExpressionAttributeValues: {
            ':ownerId': params.ownerId,
          },
        }),
      );
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        return false;
      }
      throw err;
    }

    await this.deleteS3ObjectSafe(
      params.ownerId,
      params.kind,
      params.assetId,
    );
    return true;
  }

  async readyImage(ownerId: string, assetId: string, ttlSeconds: number) {
    const record = await this.readAsset('image', assetId);
    if (!record || record.ownerId !== ownerId || record.status !== 'ready') return;
    const signed = await this.createDownloadUrl({
      ownerId,
      kind: 'image',
      assetId,
      ttlSeconds,
    });
    return toPublicMediaItem(record, signed.url);
  }

  private async readAsset(kind: MediaKind, assetId: string) {
    const output = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: mediaPk(kind, assetId), SK: MEDIA_SK },
        ConsistentRead: true,
      }),
    )) as GetCommandOutput;
    return output.Item ? parseMediaItemRecord(output.Item) : undefined;
  }

  async getAssetAccessStatus(params: {
    requesterId: string;
    kind: MediaKind;
    assetId: string;
  }): Promise<MediaOwnershipStatus> {
    const record = await this.readAsset(params.kind, params.assetId);
    if (!record || this.isExpiredPending(record)) {
      return 'not_found';
    }
    if (record.ownerId !== params.requesterId) {
      return 'foreign';
    }
    return record.status === 'ready' ? 'ready' : 'pending';
  }

  async createDownloadUrl(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
    ttlSeconds: number;
  }): Promise<SignedDownloadUrl> {
    const getCommand = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: mediaS3Key(params.ownerId, params.kind, params.assetId),
    });
    const url = await this.presignUrl(this.s3Client, getCommand, {
      expiresIn: params.ttlSeconds,
    });
    const expiresAt = new Date(
      this.now() + params.ttlSeconds * 1000,
    ).toISOString();
    return { url, expiresAt };
  }
}
