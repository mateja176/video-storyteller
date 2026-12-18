import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { LambdaEvent } from 'hono/aws-lambda';

type HttpApiV2Event = Extract<LambdaEvent, { rawPath: string }>;
import {
  CognitoAuthVerifier,
  DynamoStoryStore,
  S3MediaStore,
  SecretsManagerIconfinderCredentialsProvider,
  STORY_GSI1_NAME,
  STORY_SK,
  MEDIA_GSI1_NAME,
  MEDIA_SK,
  mediaGsi1Sk,
  mediaPk,
  mediaS3Key,
  storyGsi1Sk,
  storyPk,
  userMediaGsi1Pk,
  userStoriesGsi1Pk,
  type DynamoDocumentClientLike,
  type DynamoMediaClientLike,
  type PresignS3UrlFn,
  type S3ClientLike,
  type S3PresignCommand,
  type SecretsManagerClientLike,
} from '../src/aws/index.ts';
import { MEDIA_LIMITS, type StoryWithId } from '../src/contract.ts';
import { createLambdaHandler, type LambdaEnv } from '../src/lambda.ts';
import type { SafeLogEntry } from '../src/ports.ts';

function conditionalCheckError(): Error {
  const err = new Error('The conditional request failed');
  err.name = 'ConditionalCheckFailedException';
  return err;
}

function s3NotFoundError(): Error & { $metadata: { httpStatusCode: number } } {
  const err = new Error('NotFound') as Error & {
    $metadata: { httpStatusCode: number };
  };
  err.name = 'NotFound';
  err.$metadata = { httpStatusCode: 404 };
  return err;
}

function makeStory(overrides: Partial<StoryWithId> = {}): StoryWithId {
  return {
    id: overrides.id ?? 'story-1',
    name: overrides.name ?? 'Demo Story',
    authorId: overrides.authorId ?? 'user-a',
    isPublic: overrides.isPublic ?? false,
    audioId: overrides.audioId ?? '',
    audioSrc: overrides.audioSrc ?? '',
    durations: overrides.durations ?? [1000],
    actions: overrides.actions ?? [],
  };
}

class MockDynamoTable implements DynamoDocumentClientLike, DynamoMediaClientLike {
  readonly items = new Map<string, Record<string, unknown>>();
  readonly sentCommands: unknown[] = [];
  queryPageSize: number | null = null;

  private compositeKey(pk: string, sk: string): string {
    return `${pk}\u0000${sk}`;
  }

  async send(command: unknown): Promise<unknown> {
    this.sentCommands.push(command);

    if (command instanceof GetCommand) {
      const key = command.input.Key as { PK: string; SK: string };
      const item = this.items.get(this.compositeKey(key.PK, key.SK));
      return { Item: item ? structuredClone(item) : undefined };
    }

    if (command instanceof PutCommand) {
      const item = structuredClone(
        command.input.Item as Record<string, unknown>,
      );
      const key = this.compositeKey(String(item.PK), String(item.SK));
      const existing = this.items.get(key);
      const condition = command.input.ConditionExpression;
      const values = command.input.ExpressionAttributeValues ?? {};

      if (condition === 'attribute_not_exists(PK)') {
        if (existing) {
          throw conditionalCheckError();
        }
      } else if (condition === 'attribute_not_exists(PK) OR authorId = :uid') {
        if (existing && existing.authorId !== values[':uid']) {
          throw conditionalCheckError();
        }
      }

      this.items.set(key, item);
      if (command.input.ReturnValues === 'ALL_OLD') {
        return { Attributes: existing ? structuredClone(existing) : undefined };
      }
      return {};
    }

    if (command instanceof UpdateCommand) {
      const keyObj = command.input.Key as { PK: string; SK: string };
      const key = this.compositeKey(keyObj.PK, keyObj.SK);
      const existing = this.items.get(key);
      const condition = command.input.ConditionExpression;
      const values = command.input.ExpressionAttributeValues ?? {};
      const names = command.input.ExpressionAttributeNames ?? {};

      if (condition === 'attribute_exists(PK) AND authorId = :uid') {
        if (!existing || existing.authorId !== values[':uid']) {
          throw conditionalCheckError();
        }
      } else if (condition === 'attribute_exists(PK) AND ownerId = :ownerId') {
        if (!existing || existing.ownerId !== values[':ownerId']) {
          throw conditionalCheckError();
        }
      }

      const updated = structuredClone(existing ?? {});
      const expr = command.input.UpdateExpression ?? '';
      const [setClauseRaw, removeClauseRaw] = expr.split(/\s+REMOVE\s+/);
      if (setClauseRaw && setClauseRaw.startsWith('SET ')) {
        const assignments = setClauseRaw.slice(4).split(',');
        for (const rawAssignment of assignments) {
          const [rawAttr, rawVal] = rawAssignment.split('=').map((s) => s.trim());
          if (!rawAttr || !rawVal) {
            continue;
          }
          const attrName = rawAttr.startsWith('#')
            ? (names[rawAttr] ?? rawAttr)
            : rawAttr;
          updated[attrName] = structuredClone(values[rawVal]);
        }
      }
      if (removeClauseRaw) {
        for (const rawAttr of removeClauseRaw.split(',').map((s) => s.trim())) {
          const attrName = rawAttr.startsWith('#')
            ? (names[rawAttr] ?? rawAttr)
            : rawAttr;
          delete updated[attrName];
        }
      }

      this.items.set(key, updated);
      if (command.input.ReturnValues === 'ALL_NEW') {
        return { Attributes: structuredClone(updated) };
      }
      return {};
    }

    if (command instanceof DeleteCommand) {
      const keyObj = command.input.Key as { PK: string; SK: string };
      const key = this.compositeKey(keyObj.PK, keyObj.SK);
      const existing = this.items.get(key);
      const condition = command.input.ConditionExpression;
      const values = command.input.ExpressionAttributeValues ?? {};

      if (condition === 'attribute_exists(PK) AND authorId = :uid') {
        if (!existing || existing.authorId !== values[':uid']) {
          throw conditionalCheckError();
        }
      } else if (condition === 'attribute_exists(PK) AND ownerId = :ownerId') {
        if (!existing || existing.ownerId !== values[':ownerId']) {
          throw conditionalCheckError();
        }
      }

      this.items.delete(key);
      return {};
    }

    if (command instanceof QueryCommand) {
      const values = command.input.ExpressionAttributeValues ?? {};
      const gsi1pk = values[':gsi1pk'];
      const matched: Record<string, unknown>[] = [];
      for (const item of this.items.values()) {
        if (item.GSI1PK !== gsi1pk) {
          continue;
        }
        if (
          command.input.FilterExpression === '#status = :ready' &&
          item.status !== values[':ready']
        ) {
          continue;
        }
        matched.push(structuredClone(item));
      }

      matched.sort((a, b) => {
        const aSk = String(a.GSI1SK ?? '');
        const bSk = String(b.GSI1SK ?? '');
        if (aSk === bSk) {
          return 0;
        }
        const ascending = aSk < bSk ? -1 : 1;
        return command.input.ScanIndexForward === false ? -ascending : ascending;
      });

      if (this.queryPageSize !== null && this.queryPageSize > 0) {
        const startIndex =
          typeof command.input.ExclusiveStartKey?.offset === 'number'
            ? command.input.ExclusiveStartKey.offset
            : 0;
        const page = matched.slice(startIndex, startIndex + this.queryPageSize);
        const nextOffset = startIndex + page.length;
        return {
          Items: page,
          LastEvaluatedKey:
            nextOffset < matched.length ? { offset: nextOffset } : undefined,
        };
      }

      return { Items: matched };
    }

    throw new Error(`Unsupported command in MockDynamoTable: ${String(command)}`);
  }
}

class MockS3Bucket implements S3ClientLike {
  readonly objects = new Map<
    string,
    { contentType: string; contentLength: number }
  >();
  readonly sentCommands: unknown[] = [];
  readonly presignedCalls: Array<{
    command: S3PresignCommand;
    expiresIn: number;
  }> = [];

  async send(command: unknown): Promise<unknown> {
    this.sentCommands.push(command);

    if (command instanceof HeadObjectCommand) {
      const key = String(command.input.Key ?? '');
      const obj = this.objects.get(key);
      if (!obj) {
        throw s3NotFoundError();
      }
      return {
        ContentLength: obj.contentLength,
        ContentType: obj.contentType,
      };
    }

    if (command instanceof DeleteObjectCommand) {
      const key = String(command.input.Key ?? '');
      this.objects.delete(key);
      return {};
    }

    throw new Error(`Unsupported command in MockS3Bucket: ${String(command)}`);
  }

  readonly presignUrl: PresignS3UrlFn = async (_client, command, options) => {
    this.presignedCalls.push({ command, expiresIn: options.expiresIn });
    const bucket = String(command.input.Bucket ?? '');
    const key = String(command.input.Key ?? '');
    if (command instanceof PutObjectCommand) {
      const ct = encodeURIComponent(String(command.input.ContentType ?? ''));
      const cl = String(command.input.ContentLength ?? '');
      return `https://${bucket}.s3.us-east-1.amazonaws.com/${key}?X-Amz-Method=PUT&X-Amz-Expires=${options.expiresIn}&ct=${ct}&cl=${cl}`;
    }
    return `https://${bucket}.s3.us-east-1.amazonaws.com/${key}?X-Amz-Method=GET&X-Amz-Expires=${options.expiresIn}`;
  };
}

function makeHttpApiV2Event(params: {
  method: string;
  path: string;
  queryString?: string;
  headers?: Record<string, string>;
  body?: string | null;
  domainName?: string;
}): HttpApiV2Event {
  const domainName = params.domainName ?? 'api-id.execute-api.us-east-1.amazonaws.com';
  const rawQueryString = params.queryString ?? '';
  const queryStringParameters: Record<string, string> = {};
  if (rawQueryString) {
    for (const [key, value] of new URLSearchParams(rawQueryString).entries()) {
      queryStringParameters[key] = value;
    }
  }
  return {
    version: '2.0',
    routeKey: 'ANY /api/{proxy+}',
    rawPath: params.path,
    rawQueryString,
    headers: {
      host: domainName,
      ...(params.headers ?? {}),
    },
    queryStringParameters: rawQueryString ? queryStringParameters : undefined,
    body: params.body ?? null,
    isBase64Encoded: false,
    requestContext: {
      accountId: '123456789012',
      apiId: 'api-id',
      authentication: null,
      authorizer: {},
      domainName,
      domainPrefix: 'api-id',
      http: {
        method: params.method,
        path: params.path,
        protocol: 'HTTP/1.1',
        sourceIp: '203.0.113.10',
        userAgent: 'node-test',
      },
      requestId: 'req-123',
      routeKey: 'ANY /api/{proxy+}',
      stage: '$default',
      time: '17/Dec/2026:18:00:00 +0000',
      timeEpoch: 1797530400000,
    },
  };
}

describe('DynamoStoryStore', () => {
  it('writes single-table keys, enforces PutCommand ConditionExpression, and distinguishes create vs update vs forbidden', async () => {
    const db = new MockDynamoTable();
    const store = new DynamoStoryStore({
      tableName: 'app-table',
      docClient: db,
    });

    const created = await store.putOwned({
      story: makeStory({ id: 'story-1', authorId: 'user-a', name: 'First' }),
      referencedMedia: ['image/img-1', 'image/img-1'],
      nowIso: '2026-12-17T10:00:00.000Z',
    });
    assert.equal(created.status, 'created');
    assert.deepEqual(created.record.referencedMedia, ['image/img-1']);

    const putCmd = db.sentCommands[0];
    assert.ok(putCmd instanceof PutCommand);
    assert.equal(putCmd.input.TableName, 'app-table');
    assert.equal(
      putCmd.input.ConditionExpression,
      'attribute_not_exists(PK) OR authorId = :uid',
    );
    assert.equal(putCmd.input.ReturnValues, 'ALL_OLD');
    assert.equal(putCmd.input.Item?.PK, storyPk('story-1'));
    assert.equal(putCmd.input.Item?.SK, STORY_SK);
    assert.equal(putCmd.input.Item?.GSI1PK, userStoriesGsi1Pk('user-a'));
    assert.equal(
      putCmd.input.Item?.GSI1SK,
      storyGsi1Sk('2026-12-17T10:00:00.000Z', 'story-1'),
    );

    const replaced = await store.putOwned({
      story: makeStory({ id: 'story-1', authorId: 'user-a', name: 'Replaced' }),
      referencedMedia: [],
      nowIso: '2026-12-17T11:00:00.000Z',
    });
    assert.equal(replaced.status, 'updated');
    assert.equal(replaced.record.story.name, 'Replaced');
    assert.equal(replaced.record.createdAt, '2026-12-17T10:00:00.000Z');
    assert.equal(replaced.record.updatedAt, '2026-12-17T11:00:00.000Z');

    const forbidden = await store.putOwned({
      story: makeStory({ id: 'story-1', authorId: 'user-b', name: 'Hijack' }),
      referencedMedia: [],
      nowIso: '2026-12-17T12:00:00.000Z',
    });
    assert.equal(forbidden.status, 'forbidden');

    const loaded = await store.getById('story-1');
    assert.ok(loaded);
    assert.equal(loaded.story.authorId, 'user-a');
    assert.equal(loaded.story.name, 'Replaced');
  });

  it('enforces authorId immutability and ConditionExpression on updateOwned and deleteOwned', async () => {
    const db = new MockDynamoTable();
    const store = new DynamoStoryStore({
      tableName: 'app-table',
      docClient: db,
    });

    await store.putOwned({
      story: makeStory({ id: 'story-1', authorId: 'user-a', name: 'Draft' }),
      referencedMedia: [],
      nowIso: '2026-12-17T10:00:00.000Z',
    });

    // Non-owner update fails conditional check -> not_found.
    const foreignUpdate = await store.updateOwned({
      storyId: 'story-1',
      authorId: 'user-b',
      story: makeStory({ id: 'story-1', authorId: 'user-b', name: 'Stolen' }),
      referencedMedia: [],
      nowIso: '2026-12-17T10:05:00.000Z',
    });
    assert.equal(foreignUpdate.status, 'not_found');

    // Owner update advances GSI1SK and never mutates authorId even if passed mismatched authorId.
    const updated = await store.updateOwned({
      storyId: 'story-1',
      authorId: 'user-a',
      story: makeStory({
        id: 'story-1',
        authorId: 'forged-user',
        name: 'Published',
        isPublic: true,
      }),
      referencedMedia: ['image/i1'],
      nowIso: '2026-12-17T12:30:00.000Z',
    });
    assert.equal(updated.status, 'updated');
    assert.equal(updated.record.story.authorId, 'user-a');
    assert.equal(updated.record.story.isPublic, true);

    const updateCmd = db.sentCommands.findLast(
      (cmd): cmd is UpdateCommand => cmd instanceof UpdateCommand,
    );
    assert.ok(updateCmd);
    assert.equal(
      updateCmd.input.ConditionExpression,
      'attribute_exists(PK) AND authorId = :uid',
    );
    assert.ok(
      !String(updateCmd.input.UpdateExpression).includes('authorId'),
      'UpdateExpression must never mutate authorId',
    );
    assert.equal(
      updateCmd.input.ExpressionAttributeValues?.[':gsi1sk'],
      storyGsi1Sk('2026-12-17T12:30:00.000Z', 'story-1'),
    );

    // Non-owner delete fails conditional check -> false.
    const foreignDelete = await store.deleteOwned({
      storyId: 'story-1',
      authorId: 'user-b',
    });
    assert.equal(foreignDelete, false);

    // Owner delete succeeds.
    const ownerDelete = await store.deleteOwned({
      storyId: 'story-1',
      authorId: 'user-a',
    });
    assert.equal(ownerDelete, true);

    const deleteCmd = db.sentCommands.findLast(
      (cmd): cmd is DeleteCommand => cmd instanceof DeleteCommand,
    );
    assert.ok(deleteCmd);
    assert.equal(
      deleteCmd.input.ConditionExpression,
      'attribute_exists(PK) AND authorId = :uid',
    );
    assert.equal(await store.getById('story-1'), null);
  });

  it('queries GSI1 with ScanIndexForward: false (newest first) and paginates', async () => {
    const db = new MockDynamoTable();
    const store = new DynamoStoryStore({
      tableName: 'app-table',
      docClient: db,
    });

    await store.putOwned({
      story: makeStory({ id: 'story-old', authorId: 'user-a', name: 'Old' }),
      referencedMedia: [],
      nowIso: '2026-12-17T08:00:00.000Z',
    });
    await store.putOwned({
      story: makeStory({ id: 'story-new', authorId: 'user-a', name: 'New' }),
      referencedMedia: [],
      nowIso: '2026-12-17T09:00:00.000Z',
    });
    await store.putOwned({
      story: makeStory({ id: 'story-other', authorId: 'user-b', name: 'Other' }),
      referencedMedia: [],
      nowIso: '2026-12-17T10:00:00.000Z',
    });

    db.queryPageSize = 1;
    const beforeQueries = db.sentCommands.filter(
      (cmd) => cmd instanceof QueryCommand,
    ).length;
    const listed = await store.listByAuthor('user-a');
    assert.deepEqual(
      listed.map((r) => r.story.id),
      ['story-new', 'story-old'],
    );

    const queryCmds = db.sentCommands
      .filter((cmd): cmd is QueryCommand => cmd instanceof QueryCommand)
      .slice(beforeQueries);
    assert.equal(queryCmds.length, 2);
    const queryCmd = queryCmds[0];
    assert.ok(queryCmd);
    assert.equal(queryCmd.input.IndexName, STORY_GSI1_NAME);
    assert.equal(queryCmd.input.ScanIndexForward, false);
    assert.equal(
      queryCmd.input.ExpressionAttributeValues?.[':gsi1pk'],
      userStoriesGsi1Pk('user-a'),
    );
    assert.deepEqual(queryCmds[1]?.input.ExclusiveStartKey, { offset: 1 });
  });
});

describe('S3MediaStore', () => {
  it('signs PutObject ContentType/ContentLength, validates HeadObject, clears ttlEpoch, lists GSI1 desc, and distinguishes all 4 access statuses', async () => {
    let nowMs = Date.parse('2026-12-17T18:00:00.000Z');
    const db = new MockDynamoTable();
    const s3 = new MockS3Bucket();
    const store = new S3MediaStore({
      tableName: 'app-table',
      bucketName: 'media-bucket',
      docClient: db,
      s3Client: s3,
      presignUrl: s3.presignUrl,
      now: () => nowMs,
    });

    const grant = await store.createPendingUpload({
      ownerId: 'user-a',
      kind: 'image',
      assetId: 'img-1',
      filename: 'scene.png',
      contentType: 'image/png',
      size: 2048,
      width: 800,
      height: 600,
      uploadUrlTtlSeconds: 300,
      nowIso: new Date(nowMs).toISOString(),
    });

    assert.equal(grant.method, 'PUT');
    assert.equal(grant.mediaRef, 'media://image/img-1');
    assert.deepEqual(grant.requiredHeaders, {
      'Content-Type': 'image/png',
      'Content-Length': '2048',
    });
    assert.equal(grant.expiresAt, '2026-12-17T18:05:00.000Z');

    // Verify presigned PutObjectCommand signed exact bucket, key, contentType, contentLength, TTL.
    const presignPut = s3.presignedCalls[0];
    assert.ok(presignPut);
    assert.ok(presignPut.command instanceof PutObjectCommand);
    assert.equal(presignPut.command.input.Bucket, 'media-bucket');
    assert.equal(
      presignPut.command.input.Key,
      mediaS3Key('user-a', 'image', 'img-1'),
    );
    assert.equal(presignPut.command.input.ContentType, 'image/png');
    assert.equal(presignPut.command.input.ContentLength, 2048);
    assert.equal(presignPut.expiresIn, 300);

    // Pending record has ttlEpoch (+3600s) and GSI1 keys.
    const pendingRaw = db.items.get(`${mediaPk('image', 'img-1')}\u0000${MEDIA_SK}`);
    assert.ok(pendingRaw);
    assert.equal(pendingRaw.status, 'pending');
    assert.equal(pendingRaw.ttlEpoch, Math.floor(nowMs / 1000) + 3600);
    assert.equal(pendingRaw.GSI1PK, userMediaGsi1Pk('user-a', 'image'));

    // Access status while pending: owner -> 'pending', other -> 'foreign', unknown -> 'not_found'.
    assert.equal(
      await store.getAssetAccessStatus({
        requesterId: 'user-a',
        kind: 'image',
        assetId: 'img-1',
      }),
      'pending',
    );
    assert.equal(
      await store.getAssetAccessStatus({
        requesterId: 'user-b',
        kind: 'image',
        assetId: 'img-1',
      }),
      'foreign',
    );
    assert.equal(
      await store.getAssetAccessStatus({
        requesterId: 'user-a',
        kind: 'image',
        assetId: 'missing-id',
      }),
      'not_found',
    );

    // Complete before S3 upload -> not_found.
    const beforeUpload = await store.completeUpload({
      ownerId: 'user-a',
      kind: 'image',
      assetId: 'img-1',
      downloadUrlTtlSeconds: 300,
      nowIso: '2026-12-17T18:01:00.000Z',
    });
    assert.equal(beforeUpload.status, 'not_found');

    // Simulate S3 PUT.
    s3.objects.set(mediaS3Key('user-a', 'image', 'img-1'), {
      contentType: 'image/png',
      contentLength: 2048,
    });

    // Other user cannot complete owner's upload -> not_found.
    const foreignComplete = await store.completeUpload({
      ownerId: 'user-b',
      kind: 'image',
      assetId: 'img-1',
      downloadUrlTtlSeconds: 300,
      nowIso: '2026-12-17T18:01:00.000Z',
    });
    assert.equal(foreignComplete.status, 'not_found');

    // Owner completes upload -> status ready, ttlEpoch removed.
    nowMs = Date.parse('2026-12-17T18:01:00.000Z');
    const completed = await store.completeUpload({
      ownerId: 'user-a',
      kind: 'image',
      assetId: 'img-1',
      downloadUrlTtlSeconds: 300,
      nowIso: new Date(nowMs).toISOString(),
    });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.item.id, 'img-1');
    assert.equal(completed.item.width, 800);
    assert.equal(completed.item.height, 600);
    assert.match(completed.item.downloadUrl, /X-Amz-Expires=300/);

    const readyRaw = db.items.get(`${mediaPk('image', 'img-1')}\u0000${MEDIA_SK}`);
    assert.ok(readyRaw);
    assert.equal(readyRaw.status, 'ready');
    assert.equal('ttlEpoch' in readyRaw, false);
    assert.equal(
      readyRaw.GSI1SK,
      mediaGsi1Sk('2026-12-17T18:01:00.000Z', 'img-1'),
    );

    // Access status when ready: owner -> 'ready', other -> 'foreign'.
    assert.equal(
      await store.getAssetAccessStatus({
        requesterId: 'user-a',
        kind: 'image',
        assetId: 'img-1',
      }),
      'ready',
    );
    assert.equal(
      await store.getAssetAccessStatus({
        requesterId: 'user-b',
        kind: 'image',
        assetId: 'img-1',
      }),
      'foreign',
    );

    // Add a second newer ready image and a pending image; listReady returns ready only, newest first.
    nowMs = Date.parse('2026-12-17T18:02:00.000Z');
    await store.createPendingUpload({
      ownerId: 'user-a',
      kind: 'image',
      assetId: 'img-2',
      filename: 'second.png',
      contentType: 'image/png',
      size: 512,
      width: 100,
      height: 100,
      uploadUrlTtlSeconds: 300,
      nowIso: new Date(nowMs).toISOString(),
    });
    s3.objects.set(mediaS3Key('user-a', 'image', 'img-2'), {
      contentType: 'image/png',
      contentLength: 512,
    });
    await store.completeUpload({
      ownerId: 'user-a',
      kind: 'image',
      assetId: 'img-2',
      downloadUrlTtlSeconds: 300,
      nowIso: new Date(nowMs).toISOString(),
    });
    await store.createPendingUpload({
      ownerId: 'user-a',
      kind: 'image',
      assetId: 'img-pending',
      filename: 'pending.png',
      contentType: 'image/png',
      size: 128,
      width: 50,
      height: 50,
      uploadUrlTtlSeconds: 300,
      nowIso: '2026-12-17T18:03:00.000Z',
    });

    const listed = await store.listReady({
      ownerId: 'user-a',
      kind: 'image',
      downloadUrlTtlSeconds: 180,
    });
    assert.deepEqual(
      listed.map((i) => i.id),
      ['img-2', 'img-1'],
    );
    assert.ok(listed.every((i) => i.downloadUrl.includes('X-Amz-Expires=180')));

    const listQuery = db.sentCommands.findLast(
      (cmd): cmd is QueryCommand => cmd instanceof QueryCommand,
    );
    assert.ok(listQuery);
    assert.equal(listQuery.input.IndexName, MEDIA_GSI1_NAME);
    assert.equal(listQuery.input.ScanIndexForward, false);
    assert.equal(listQuery.input.FilterExpression, '#status = :ready');

    // createDownloadUrl passes exact ttlSeconds (both 300s and 60s).
    const signed60 = await store.createDownloadUrl({
      ownerId: 'user-a',
      kind: 'image',
      assetId: 'img-1',
      ttlSeconds: 60,
    });
    const lastPresign = s3.presignedCalls.at(-1);
    assert.ok(lastPresign);
    assert.ok(lastPresign.command instanceof GetObjectCommand);
    assert.equal(lastPresign.expiresIn, 60);
    assert.equal(signed60.expiresAt, '2026-12-17T18:03:00.000Z');

    // deleteOwned rejects non-owner without touching S3, then deletes both DDB and S3 for owner.
    const deleteForeign = await store.deleteOwned({
      ownerId: 'user-b',
      kind: 'image',
      assetId: 'img-1',
    });
    assert.equal(deleteForeign, false);
    assert.equal(s3.objects.has(mediaS3Key('user-a', 'image', 'img-1')), true);

    const deleteOwner = await store.deleteOwned({
      ownerId: 'user-a',
      kind: 'image',
      assetId: 'img-1',
    });
    assert.equal(deleteOwner, true);
    assert.equal(s3.objects.has(mediaS3Key('user-a', 'image', 'img-1')), false);
    assert.equal(
      await store.getAssetAccessStatus({
        requesterId: 'user-a',
        kind: 'image',
        assetId: 'img-1',
      }),
      'not_found',
    );
  });

  it('deletes invalid, empty, mismatched, and oversized S3 objects during completeUpload', async () => {
    const nowMs = Date.parse('2026-12-17T18:00:00.000Z');
    const nowIso = new Date(nowMs).toISOString();
    const db = new MockDynamoTable();
    const s3 = new MockS3Bucket();
    const store = new S3MediaStore({
      tableName: 'app-table',
      bucketName: 'media-bucket',
      docClient: db,
      s3Client: s3,
      presignUrl: s3.presignUrl,
      now: () => nowMs,
    });

    const cases: Array<{
      assetId: string;
      declaredSize: number;
      actualSize: number;
      actualType: string;
      expectedStatus: 'invalid_object' | 'payload_too_large';
    }> = [
      {
        assetId: 'empty-img',
        declaredSize: 100,
        actualSize: 0,
        actualType: 'image/png',
        expectedStatus: 'invalid_object',
      },
      {
        assetId: 'oversized-img',
        declaredSize: 100,
        actualSize: MEDIA_LIMITS.image.maxBytes + 1,
        actualType: 'image/png',
        expectedStatus: 'payload_too_large',
      },
      {
        assetId: 'mismatched-size',
        declaredSize: 100,
        actualSize: 200,
        actualType: 'image/png',
        expectedStatus: 'invalid_object',
      },
      {
        assetId: 'bad-mime',
        declaredSize: 100,
        actualSize: 100,
        actualType: 'application/javascript',
        expectedStatus: 'invalid_object',
      },
    ];

    for (const tc of cases) {
      await store.createPendingUpload({
        ownerId: 'user-a',
        kind: 'image',
        assetId: tc.assetId,
        filename: `${tc.assetId}.png`,
        contentType: 'image/png',
        size: tc.declaredSize,
        width: 10,
        height: 10,
        uploadUrlTtlSeconds: 300,
        nowIso,
      });

      const key = mediaS3Key('user-a', 'image', tc.assetId);
      s3.objects.set(key, {
        contentType: tc.actualType,
        contentLength: tc.actualSize,
      });

      const res = await store.completeUpload({
        ownerId: 'user-a',
        kind: 'image',
        assetId: tc.assetId,
        downloadUrlTtlSeconds: 300,
        nowIso,
      });
      assert.equal(res.status, tc.expectedStatus);
      assert.equal(
        s3.objects.has(key),
        false,
        `expected invalid S3 object ${tc.assetId} to be deleted`,
      );
    }
  });

  it('treats expired pending uploads as not_found in getAssetAccessStatus and completeUpload', async () => {
    let nowMs = Date.parse('2026-12-17T18:00:00.000Z');
    const db = new MockDynamoTable();
    const s3 = new MockS3Bucket();
    const store = new S3MediaStore({
      tableName: 'app-table',
      bucketName: 'media-bucket',
      docClient: db,
      s3Client: s3,
      presignUrl: s3.presignUrl,
      now: () => nowMs,
      pendingTtlSeconds: 60,
    });

    await store.createPendingUpload({
      ownerId: 'user-a',
      kind: 'audio',
      assetId: 'aud-exp',
      filename: 'clip.wav',
      contentType: 'audio/wav',
      size: 512,
      uploadUrlTtlSeconds: 300,
      nowIso: new Date(nowMs).toISOString(),
    });
    s3.objects.set(mediaS3Key('user-a', 'audio', 'aud-exp'), {
      contentType: 'audio/wav',
      contentLength: 512,
    });

    nowMs += 61_000;
    assert.equal(
      await store.getAssetAccessStatus({
        requesterId: 'user-a',
        kind: 'audio',
        assetId: 'aud-exp',
      }),
      'not_found',
    );
    assert.equal(
      (
        await store.completeUpload({
          ownerId: 'user-a',
          kind: 'audio',
          assetId: 'aud-exp',
          downloadUrlTtlSeconds: 300,
          nowIso: new Date(nowMs).toISOString(),
        })
      ).status,
      'not_found',
    );
  });
});

describe('CognitoAuthVerifier', () => {
  it('maps Cognito ID token claims to strictly 5 User fields with name fallbacks', async () => {
    const verifierFull = new CognitoAuthVerifier({
      verifier: {
        async verify(token) {
          assert.equal(token, 'valid-jwt');
          return {
            sub: 'cognito-sub-123',
            name: 'Ada Lovelace',
            'cognito:username': 'google_12345',
            email: 'ada@example.com',
            phone_number: '+15550100',
            picture: 'https://lh3.googleusercontent.com/ada',
            token_use: 'id',
            aud: 'client-123',
            exp: 9999999999,
            identities: [{ userId: '12345' }],
          };
        },
      },
    });

    const fullUser = await verifierFull.verifyIdToken('valid-jwt');
    assert.deepEqual(fullUser, {
      uid: 'cognito-sub-123',
      displayName: 'Ada Lovelace',
      email: 'ada@example.com',
      phoneNumber: '+15550100',
      photoURL: 'https://lh3.googleusercontent.com/ada',
    });
    assert.deepEqual(Object.keys(fullUser).sort(), [
      'displayName',
      'email',
      'phoneNumber',
      'photoURL',
      'uid',
    ]);

    const verifierFallback = new CognitoAuthVerifier({
      verifier: {
        async verify() {
          return {
            sub: 'cognito-sub-456',
            'cognito:username': 'grace_hopper',
            email: 'grace@example.com',
          };
        },
      },
    });
    const fallbackUser = await verifierFallback.verifyIdToken('t');
    assert.equal(fallbackUser.displayName, 'grace_hopper');
    assert.equal(fallbackUser.phoneNumber, null);
    assert.equal(fallbackUser.photoURL, null);

    const verifierEmailFallback = new CognitoAuthVerifier({
      verifier: {
        async verify() {
          return {
            sub: 'cognito-sub-789',
            email: 'alan@example.com',
          };
        },
      },
    });
    const emailUser = await verifierEmailFallback.verifyIdToken('t');
    assert.equal(emailUser.displayName, 'alan@example.com');
  });

  it('rejects missing/empty sub and propagates underlying verifier errors', async () => {
    const missingSub = new CognitoAuthVerifier({
      verifier: {
        async verify() {
          return { email: 'nosub@example.com' };
        },
      },
    });
    await assert.rejects(() => missingSub.verifyIdToken('t'), /sub/i);

    const failedVerify = new CognitoAuthVerifier({
      verifier: {
        async verify() {
          throw new Error('Token expired');
        },
      },
    });
    await assert.rejects(() => failedVerify.verifyIdToken('t'), /Token expired/);
  });
});

describe('SecretsManagerIconfinderCredentialsProvider', () => {
  it('returns null without AWS call when secretArn is unset', async () => {
    let calls = 0;
    const provider = new SecretsManagerIconfinderCredentialsProvider({
      secretArn: '',
      client: {
        async send() {
          calls += 1;
          return {};
        },
      },
    });

    assert.equal(await provider.getCredentials(), null);
    assert.equal(calls, 0);
  });

  it('caches credentials, coalesces concurrent reads, refreshes after TTL, and never logs secrets', async () => {
    let nowMs = 1_700_000_000_000;
    let calls = 0;
    const logs: SafeLogEntry[] = [];
    const secretValue = 'super-sensitive-iconfinder-secret-xyz';

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const client: SecretsManagerClientLike = {
      async send(command) {
        assert.ok(command instanceof GetSecretValueCommand);
        assert.equal(
          command.input.SecretId,
          'arn:aws:secretsmanager:us-east-1:123456789012:secret:iconfinder',
        );
        calls += 1;
        if (calls === 1) {
          await firstGate;
        }
        return {
          SecretString: JSON.stringify({
            clientId: 'if-client-id',
            clientSecret: secretValue,
          }),
        };
      },
    };

    const provider = new SecretsManagerIconfinderCredentialsProvider({
      secretArn:
        'arn:aws:secretsmanager:us-east-1:123456789012:secret:iconfinder',
      client,
      cacheTtlMs: 300_000,
      now: () => nowMs,
      logger: (entry) => logs.push(entry),
    });

    // Two concurrent calls coalesce into a single Secrets Manager GetSecretValue call.
    const p1 = provider.getCredentials();
    const p2 = provider.getCredentials();
    releaseFirst();
    const [c1, c2] = await Promise.all([p1, p2]);
    assert.deepEqual(c1, {
      clientId: 'if-client-id',
      clientSecret: secretValue,
    });
    assert.deepEqual(c2, c1);
    assert.equal(calls, 1);

    // Subsequent call within TTL uses cache.
    nowMs += 299_000;
    const c3 = await provider.getCredentials();
    assert.deepEqual(c3, c1);
    assert.equal(calls, 1);

    // After TTL expires, fetches again.
    nowMs += 2_000;
    const c4 = await provider.getCredentials();
    assert.deepEqual(c4, c1);
    assert.equal(calls, 2);

    assert.equal(JSON.stringify(logs).includes(secretValue), false);
  });

  it('returns null safely on malformed/empty secrets or AWS errors without leaking secret text to logs', async () => {
    const logs: SafeLogEntry[] = [];
    const leakedText = 'TOP_SECRET_VALUE_999';

    const malformedProvider = new SecretsManagerIconfinderCredentialsProvider({
      secretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:bad',
      client: {
        async send() {
          return { SecretString: `not-json-${leakedText}` };
        },
      },
      logger: (entry) => logs.push(entry),
    });
    assert.equal(await malformedProvider.getCredentials(), null);

    const errorProvider = new SecretsManagerIconfinderCredentialsProvider({
      secretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:err',
      client: {
        async send() {
          throw new Error(`AWS error containing ${leakedText}`);
        },
      },
      logger: (entry) => logs.push(entry),
    });
    assert.equal(await errorProvider.getCredentials(), null);

    assert.equal(logs.length, 2);
    assert.equal(JSON.stringify(logs).includes(leakedText), false);
  });
});

describe('Lambda HTTP API v2 entrypoint (backend/src/lambda.ts)', () => {
  it('handles /api/me, /api/public/stories/:id, public media 302 redirect + unpublish revocation, and returns 404 for /api/local-auth/token', async () => {
    const nowMs = Date.parse('2026-12-17T18:00:00.000Z');
    const db = new MockDynamoTable();
    const s3 = new MockS3Bucket();

    const env: LambdaEnv = {
      TABLE_NAME: 'vs-prod-table',
      MEDIA_BUCKET_NAME: 'vs-prod-media-bucket',
      COGNITO_USER_POOL_ID: 'us-east-1_example',
      COGNITO_CLIENT_ID: 'spa-client-id',
      ALLOWED_ORIGINS: 'https://d111111abcdef8.cloudfront.net',
      PUBLIC_API_ORIGIN: 'https://d111111abcdef8.cloudfront.net',
      MEDIA_URL_TTL_SECONDS: '300',
      PUBLIC_MEDIA_REDIRECT_TTL_SECONDS: '60',
    };

    const lambdaHandler = createLambdaHandler(env, {
      dynamoDocClient: db,
      s3Client: s3,
      presignUrl: s3.presignUrl,
      jwtVerifier: {
        async verify(token) {
          if (token === 'owner-token') {
            return {
              sub: 'user-owner',
              name: 'Story Owner',
              email: 'owner@example.com',
              picture: 'https://example.com/pic.png',
              extra_claim: 'must-be-stripped',
            };
          }
          throw new Error('Invalid token');
        },
      },
      now: () => nowMs,
    });

    // 1. /api/local-auth/token is NEVER mounted in Lambda -> 404.
    const localAuthRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'POST',
        path: '/api/local-auth/token',
        headers: {
          origin: 'https://d111111abcdef8.cloudfront.net',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ uid: 'hacker' }),
      }),
    );
    assert.equal(localAuthRes.statusCode, 404);
    assert.equal(localAuthRes.headers?.['cache-control'], 'no-store');
    assert.equal(localAuthRes.headers?.['x-content-type-options'], 'nosniff');

    // 2. GET /api/me verifies Cognito token and returns strictly 5 fields + CORS + security headers.
    const meRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'GET',
        path: '/api/me',
        headers: {
          authorization: 'Bearer owner-token',
          origin: 'https://d111111abcdef8.cloudfront.net',
        },
      }),
    );
    assert.equal(meRes.statusCode, 200);
    assert.equal(
      meRes.headers?.['access-control-allow-origin'],
      'https://d111111abcdef8.cloudfront.net',
    );
    assert.equal(meRes.headers?.['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(meRes.body), {
      user: {
        uid: 'user-owner',
        displayName: 'Story Owner',
        email: 'owner@example.com',
        phoneNumber: null,
        photoURL: 'https://example.com/pic.png',
      },
    });

    // 3. Disallowed origin is rejected with 403.
    const badOriginRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'GET',
        path: '/api/me',
        headers: {
          authorization: 'Bearer owner-token',
          origin: 'http://localhost:3000',
        },
      }),
    );
    assert.equal(badOriginRes.statusCode, 403);

    // 4. Upload & complete an image via Lambda HTTP API v2 events.
    const grantRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'POST',
        path: '/api/media/upload-url',
        headers: {
          authorization: 'Bearer owner-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'image',
          filename: 'hero.png',
          contentType: 'image/png',
          size: 1024,
          width: 400,
          height: 300,
        }),
      }),
    );
    assert.equal(grantRes.statusCode, 200);
    const grant = JSON.parse(grantRes.body) as {
      assetId: string;
      mediaRef: string;
    };

    s3.objects.set(mediaS3Key('user-owner', 'image', grant.assetId), {
      contentType: 'image/png',
      contentLength: 1024,
    });

    const completeRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'POST',
        path: '/api/media/complete',
        headers: {
          authorization: 'Bearer owner-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ kind: 'image', assetId: grant.assetId }),
      }),
    );
    assert.equal(completeRes.statusCode, 201);

    // 5. PUT public story referencing media://image/<assetId>.
    const putStoryRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'PUT',
        path: '/api/stories/pub-story-1',
        headers: {
          authorization: 'Bearer owner-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Public Story',
          isPublic: true,
          audioId: '',
          audioSrc: '',
          durations: [1000],
          actions: [
            {
              type: 'create',
              payload: {
                type: 'image',
                payload: {
                  id: 'blk-1',
                  top: 0,
                  left: 0,
                  width: 100,
                  height: 100,
                  block: {
                    name: 'hero.png',
                    downloadUrl: grant.mediaRef,
                  },
                },
              },
            },
          ],
        }),
      }),
    );
    assert.equal(putStoryRes.statusCode, 201);

    // 6. Anonymous GET /api/public/stories/pub-story-1 -> 200 with public redirect URL.
    const publicStoryRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'GET',
        path: '/api/public/stories/pub-story-1',
      }),
    );
    assert.equal(publicStoryRes.statusCode, 200);
    const publicBody = JSON.parse(publicStoryRes.body) as {
      story: StoryWithId;
      mediaUrls: Record<string, string>;
    };
    assert.equal(publicBody.story.id, 'pub-story-1');
    assert.equal(
      publicBody.mediaUrls[grant.mediaRef],
      `https://d111111abcdef8.cloudfront.net/api/public/stories/pub-story-1/media/image/${grant.assetId}`,
    );

    // 7. Anonymous GET /api/public/stories/pub-story-1/media/image/:id -> 302 + Cache-Control: no-store, private.
    const redirectRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'GET',
        path: `/api/public/stories/pub-story-1/media/image/${grant.assetId}`,
      }),
    );
    assert.equal(redirectRes.statusCode, 302);
    assert.equal(redirectRes.headers?.['cache-control'], 'no-store, private');
    assert.equal(redirectRes.headers?.['referrer-policy'], 'no-referrer');
    assert.equal(redirectRes.headers?.['x-content-type-options'], 'nosniff');
    assert.match(
      String(redirectRes.headers?.location),
      new RegExp(
        `^https://vs-prod-media-bucket\\.s3\\.us-east-1\\.amazonaws\\.com/media/user-owner/image/${grant.assetId}\\?X-Amz-Method=GET&X-Amz-Expires=60$`,
      ),
    );

    const headRedirectRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'HEAD',
        path: `/api/public/stories/pub-story-1/media/image/${grant.assetId}`,
      }),
    );
    assert.equal(headRedirectRes.statusCode, 302);
    assert.equal(headRedirectRes.headers?.['cache-control'], 'no-store, private');
    assert.equal(headRedirectRes.headers?.location, redirectRes.headers?.location);

    // 8. Unpublish story -> public story and public media redirect immediately return 404.
    const unpublishRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'PATCH',
        path: '/api/stories/pub-story-1',
        headers: {
          authorization: 'Bearer owner-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ isPublic: false }),
      }),
    );
    assert.equal(unpublishRes.statusCode, 200);

    const revokedStoryRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'GET',
        path: '/api/public/stories/pub-story-1',
      }),
    );
    assert.equal(revokedStoryRes.statusCode, 404);

    const revokedMediaRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'GET',
        path: `/api/public/stories/pub-story-1/media/image/${grant.assetId}`,
      }),
    );
    assert.equal(revokedMediaRes.statusCode, 404);
    assert.equal(revokedMediaRes.headers?.['cache-control'], 'no-store');
  });

  it('rejects localhost Origin when ALLOWED_ORIGINS is empty and returns 503 for IconFinder when secret ARN is unset', async () => {
    const db = new MockDynamoTable();
    const s3 = new MockS3Bucket();

    const lambdaHandler = createLambdaHandler(
      {
        TABLE_NAME: 'vs-prod-table',
        MEDIA_BUCKET_NAME: 'vs-prod-media-bucket',
        COGNITO_USER_POOL_ID: 'us-east-1_example',
        COGNITO_CLIENT_ID: 'spa-client-id',
      },
      {
        dynamoDocClient: db,
        s3Client: s3,
        presignUrl: s3.presignUrl,
        jwtVerifier: {
          async verify() {
            return { sub: 'user-1', email: 'u@example.com' };
          },
        },
      },
    );

    const corsRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'GET',
        path: '/api/me',
        headers: {
          authorization: 'Bearer token',
          origin: 'http://localhost:3000',
        },
      }),
    );
    assert.equal(corsRes.statusCode, 403);

    const iconfinderRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'GET',
        path: '/api/iconfinder/search',
        queryString: 'query=cat',
        headers: {
          authorization: 'Bearer token',
        },
      }),
    );
    assert.equal(iconfinderRes.statusCode, 503);
    assert.equal(JSON.parse(iconfinderRes.body).error, 'service_unavailable');
  });

  it('wires SecretsManagerIconfinderCredentialsProvider into /api/iconfinder/search over HTTP API v2', async () => {
    const db = new MockDynamoTable();
    const s3 = new MockS3Bucket();
    let secretFetches = 0;

    const lambdaHandler = createLambdaHandler(
      {
        TABLE_NAME: 'vs-prod-table',
        MEDIA_BUCKET_NAME: 'vs-prod-media-bucket',
        COGNITO_USER_POOL_ID: 'us-east-1_example',
        COGNITO_CLIENT_ID: 'spa-client-id',
        ICONFINDER_SECRET_ARN:
          'arn:aws:secretsmanager:us-east-1:123456789012:secret:iconfinder-prod',
      },
      {
        dynamoDocClient: db,
        s3Client: s3,
        presignUrl: s3.presignUrl,
        jwtVerifier: {
          async verify() {
            return { sub: 'user-if', email: 'if@example.com' };
          },
        },
        secretsManagerClient: {
          async send() {
            secretFetches += 1;
            return {
              SecretString: JSON.stringify({
                clientId: 'prod-client-id',
                clientSecret: 'prod-client-secret',
              }),
            };
          },
        },
        iconfinder: {
          fetchFn: async (input) => {
            const url = String(input);
            if (url.includes('/oauth2/token')) {
              return new Response(
                JSON.stringify({ access_token: 'upstream-jwt', expires_in: 600 }),
                {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                },
              );
            }
            return new Response(
              JSON.stringify({ icons: [{ icon_id: 42 }], total_count: 1 }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          },
        },
      },
    );

    const searchRes = await lambdaHandler(
      makeHttpApiV2Event({
        method: 'GET',
        path: '/api/iconfinder/search',
        queryString: 'query=rocket&count=5',
        headers: { authorization: 'Bearer token' },
      }),
    );
    assert.equal(searchRes.statusCode, 200);
    assert.deepEqual(JSON.parse(searchRes.body), {
      icons: [{ icon_id: 42 }],
      total_count: 1,
    });
    assert.equal(secretFetches, 1);
  });

  it('presigns nonempty image and audio PUTs without empty-body checksums while signing content-length, expiry, and keeping GET response checksum mode unchanged', async () => {
    const awsEnvOverrides: Record<string, string | undefined> = {
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
      AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_SDK_LOAD_CONFIG: '0',
      AWS_CONFIG_FILE: '/dev/null',
      AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
      AWS_SESSION_TOKEN: undefined,
      AWS_PROFILE: undefined,
      AWS_DEFAULT_REGION: undefined,
      AWS_REQUEST_CHECKSUM_CALCULATION: undefined,
      AWS_RESPONSE_CHECKSUM_VALIDATION: undefined,
    };
    const previousEnv = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(awsEnvOverrides)) {
      previousEnv.set(key, process.env[key]);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }

    try {
      const nowMs = Date.parse('2026-12-17T18:00:00.000Z');
      const db = new MockDynamoTable();
      const lambdaHandler = createLambdaHandler(
        {
          TABLE_NAME: 'vs-prod-table',
          MEDIA_BUCKET_NAME: 'vs-prod-media-bucket',
          COGNITO_USER_POOL_ID: 'us-east-1_example',
          COGNITO_CLIENT_ID: 'spa-client-id',
          UPLOAD_URL_TTL_SECONDS: '240',
          PUBLIC_MEDIA_REDIRECT_TTL_SECONDS: '60',
        },
        {
          dynamoDocClient: db,
          jwtVerifier: {
            async verify() {
              return { sub: 'user-owner', email: 'owner@example.com' };
            },
          },
          now: () => nowMs,
        },
      );

      const cases = [
        {
          kind: 'image' as const,
          filename: 'hero.png',
          contentType: 'image/png',
          size: 2048,
          width: 800,
          height: 600,
        },
        {
          kind: 'audio' as const,
          filename: 'clip.wav',
          contentType: 'audio/wav',
          size: 4096,
        },
      ];

      const grants = new Map<'image' | 'audio', { assetId: string }>();
      for (const tc of cases) {
        const res = await lambdaHandler(
          makeHttpApiV2Event({
            method: 'POST',
            path: '/api/media/upload-url',
            headers: {
              authorization: 'Bearer owner-token',
              'content-type': 'application/json',
            },
            body: JSON.stringify(tc),
          }),
        );
        assert.equal(res.statusCode, 200);
        const grant = JSON.parse(res.body) as {
          assetId: string;
          kind: 'image' | 'audio';
          uploadUrl: string;
          method: string;
          requiredHeaders: Record<string, string>;
          expiresAt: string;
        };
        grants.set(tc.kind, { assetId: grant.assetId });

        assert.equal(grant.kind, tc.kind);
        assert.equal(grant.method, 'PUT');
        assert.deepEqual(grant.requiredHeaders, {
          'Content-Type': tc.contentType,
          'Content-Length': String(tc.size),
        });
        assert.equal(grant.expiresAt, '2026-12-17T18:04:00.000Z');

        const url = new URL(grant.uploadUrl);
        assert.equal(url.protocol, 'https:');
        assert.equal(
          url.hostname,
          'vs-prod-media-bucket.s3.us-east-1.amazonaws.com',
        );
        assert.equal(
          url.pathname,
          `/${mediaS3Key('user-owner', tc.kind, grant.assetId)}`,
        );
        assert.equal(url.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
        assert.equal(
          url.searchParams.get('X-Amz-Content-Sha256'),
          'UNSIGNED-PAYLOAD',
        );
        assert.equal(url.searchParams.get('X-Amz-Expires'), '240');
        assert.equal(
          url.searchParams.get('X-Amz-SignedHeaders'),
          'content-length;host',
        );
        const queryKeys = Array.from(url.searchParams.keys(), (k) =>
          k.toLowerCase(),
        );
        assert.equal(
          queryKeys.some(
            (k) =>
              k.startsWith('x-amz-checksum-') ||
              k.startsWith('x-amz-sdk-checksum-'),
          ),
          false,
        );
        assert.equal(url.toString().includes('AAAAAA'), false);
      }

      // Confirm presigned GET keeps default SDK response checksum validation unchanged.
      const imageAssetId = grants.get('image')!.assetId;
      await new DynamoStoryStore({
        tableName: 'vs-prod-table',
        docClient: db,
      }).putOwned({
        story: makeStory({
          id: 'pub-story-checksum',
          authorId: 'user-owner',
          isPublic: true,
        }),
        referencedMedia: [`image/${imageAssetId}`],
        nowIso: new Date(nowMs).toISOString(),
      });
      const redirectRes = await lambdaHandler(
        makeHttpApiV2Event({
          method: 'GET',
          path: `/api/public/stories/pub-story-checksum/media/image/${imageAssetId}`,
        }),
      );
      assert.equal(redirectRes.statusCode, 302);
      const getUrl = new URL(String(redirectRes.headers?.location));
      assert.equal(getUrl.searchParams.get('x-amz-checksum-mode'), 'ENABLED');
      assert.equal(getUrl.searchParams.get('X-Amz-Expires'), '60');
    } finally {
      for (const [key, value] of previousEnv.entries()) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });
});
