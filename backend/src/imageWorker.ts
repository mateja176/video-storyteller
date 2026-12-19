import { S3Client } from '@aws-sdk/client-s3';
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { documentClient, jobKey } from './aws/generation.ts';
import { S3MediaStore } from './aws/s3MediaStore.ts';
import type { ImageInput } from './generation.ts';
import { saveImage } from './generation.ts';
import type { MediaStore } from './ports.ts';

export async function generate(
  data: ImageInput,
  apiKey: string,
  reference?: Blob,
  request = fetch,
) {
  const params = {
    model: 'gpt-image-2.6-flare',
    size: '1024x1024',
    quality: 'medium',
    output_format: 'png',
    background: data.transparent ? 'transparent' : 'opaque',
    prompt: 'Create a ' + data.style + ' illustration. ' + data.prompt,
  };
  const headers = new Headers({ Authorization: 'Bearer ' + apiKey });
  let body: FormData | string;
  if (reference) {
    body = new FormData();
    for (const [k, v] of Object.entries(params)) body.set(k, v);
    body.set('image', reference, 'reference.' + reference.type.split('/')[1]);
  } else {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(params);
  }
  const res = await request(
    'https://api.openai.com/v1/images/' + (reference ? 'edits' : 'generations'),
    {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(180000),
    },
  );
  if (!res.ok) throw Error('Generation failed');
  const encoded = ((await res.json()) as { data?: { b64_json?: string }[] })
    .data?.[0]?.b64_json;
  if (!encoded) throw Error('Missing output');
  return Buffer.from(encoded, 'base64');
}

async function render(ownerId: string, data: ImageInput, media: MediaStore) {
  let reference: Blob | undefined;
  if (data.referenceAssetId) {
    const assetId = data.referenceAssetId;
    if (
      (await media.getAssetAccessStatus({
        requesterId: ownerId,
        kind: 'image',
        assetId,
      })) !== 'ready'
    )
      throw Error('Missing reference');
    const signed = await media.createDownloadUrl({
      ownerId,
      kind: 'image',
      assetId,
      ttlSeconds: 60,
    });
    const res = await fetch(signed.url, {
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw Error('Reference unavailable');
    reference = await res.blob();
    if (
      !['image/png', 'image/jpeg', 'image/webp'].includes(reference.type) ||
      reference.size > 20 * 1024 * 1024
    )
      throw Error('Unsupported reference');
  }
  const secret = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: process.env.OPENAI_SECRET_ARN }),
  );
  const key = JSON.parse(secret.SecretString ?? '{}').apiKey;
  if (typeof key !== 'string' || !key.trim()) throw Error('Missing key');
  return saveImage(media, ownerId, await generate(data, key, reference));
}

export async function runJob(
  db: DynamoDBDocumentClient,
  TableName: string,
  owner: string,
  id: string,
  execute: (input: ImageInput) => Promise<string>,
) {
  const Key = jobKey(owner, id);
  const names = { '#s': 'status', '#data': 'data' };
  let data: ImageInput;
  try {
    const claim = await db.send(
      new UpdateCommand({
        TableName,
        Key,
        ConditionExpression: '#s = :queued AND deadline > :now',
        UpdateExpression: 'SET #s = :running REMOVE #data',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: {
          ':queued': 'queued',
          ':running': 'running',
          ':now': Date.now(),
        },
        ReturnValues: 'ALL_OLD',
      }),
    );
    data = claim.Attributes!.data;
  } catch (err) {
    if (err instanceof Error && err.name === 'ConditionalCheckFailedException')
      return;
    throw err;
  }
  // Never repeat a paid call after a timeout or an ambiguous delivery.
  const assetId = await execute(data).catch(() => null);
  await db.send(
    new UpdateCommand({
      TableName,
      Key,
      UpdateExpression: 'SET #s = :status, assetId = :id',
      ConditionExpression: '#s = :running',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':running': 'running',
        ':status': assetId ? 'completed' : 'failed',
        ':id': assetId,
      },
    }),
  );
}
export async function handler(event: { Records: { body: string }[] }) {
  const db = documentClient(),
    tableName = process.env.TABLE_NAME!;
  const media = new S3MediaStore({
    tableName,
    bucketName: process.env.MEDIA_BUCKET_NAME!,
    docClient: db,
    s3Client: new S3Client({ requestChecksumCalculation: 'WHEN_REQUIRED' }),
  });
  for (const record of event.Records) {
    const { owner, jobId } = JSON.parse(record.body);
    await runJob(db, tableName, owner, jobId, (data) =>
      render(owner, data, media),
    );
  }
}
