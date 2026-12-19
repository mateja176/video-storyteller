import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { awsGeneration } from './aws/generation.ts';
import type { Hono } from 'hono';
import { handle } from 'hono/aws-lambda';
import { createApp } from './app.ts';
import {
  CognitoAuthVerifier,
  DynamoStoryStore,
  S3MediaStore,
  type CognitoJwtVerifierLike,
  type DynamoDocumentClientLike,
  type DynamoMediaClientLike,
  type PresignS3UrlFn,
  type S3ClientLike,
} from './aws/index.ts';
import { defaultSafeLogger, parseAllowedOrigins } from './http.ts';
import type {
  AuthVerifier,
  MediaStore,
  SafeLogger,
  StoryStore,
} from './ports.ts';

export interface LambdaEnv {
  TABLE_NAME?: string;
  MEDIA_BUCKET_NAME?: string;
  COGNITO_USER_POOL_ID?: string;
  COGNITO_CLIENT_ID?: string;
  ALLOWED_ORIGINS?: string;
  PUBLIC_API_ORIGIN?: string;
  MEDIA_URL_TTL_SECONDS?: string;
  PUBLIC_MEDIA_REDIRECT_TTL_SECONDS?: string;
  UPLOAD_URL_TTL_SECONDS?: string;
  [key: string]: string | undefined;
}

export interface LambdaAppDependencies {
  authVerifier?: AuthVerifier;
  storyStore?: StoryStore;
  mediaStore?: MediaStore;
  dynamoDocClient?: DynamoDocumentClientLike & DynamoMediaClientLike;
  s3Client?: S3ClientLike;
  presignUrl?: PresignS3UrlFn;
  jwtVerifier?: CognitoJwtVerifierLike;
  now?: () => number;
  logger?: SafeLogger;
}

export type LambdaHandler = ReturnType<typeof handle>;

function requireEnv(env: LambdaEnv, key: keyof LambdaEnv): string {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${String(key)}`);
  }
  return value;
}

function parsePositiveIntEnv(raw?: string): number | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function createLambdaApp(
  env: LambdaEnv = process.env,
  deps: LambdaAppDependencies = {},
): Hono {
  const logger = deps.logger ?? defaultSafeLogger;
  const now = deps.now ?? (() => Date.now());

  const needsDefaultDynamo = !deps.storyStore || !deps.mediaStore;
  const docClient: (DynamoDocumentClientLike & DynamoMediaClientLike) | undefined =
    deps.dynamoDocClient ??
    (needsDefaultDynamo
      ? DynamoDBDocumentClient.from(new DynamoDBClient({}), {
          marshallOptions: { removeUndefinedValues: true },
        })
      : undefined);

  const tableName = needsDefaultDynamo ? requireEnv(env, 'TABLE_NAME') : undefined;
  const mediaBucketName = env.MEDIA_BUCKET_NAME?.trim() || undefined;

  const storyStore =
    deps.storyStore ??
    new DynamoStoryStore({
      tableName: tableName!,
      docClient: docClient!,
    });

  const mediaStore =
    deps.mediaStore ??
    new S3MediaStore({
      tableName: tableName!,
      bucketName: mediaBucketName ?? requireEnv(env, 'MEDIA_BUCKET_NAME'),
      docClient: docClient!,
      s3Client:
        deps.s3Client ??
        new S3Client({
          // Prevent AWS SDK v3 from binding an empty-body CRC32 checksum to presigned PUT URLs.
          requestChecksumCalculation: 'WHEN_REQUIRED',
        }),
      presignUrl: deps.presignUrl,
      now,
    });

  const authVerifier =
    deps.authVerifier ??
    (deps.jwtVerifier
      ? new CognitoAuthVerifier({ verifier: deps.jwtVerifier })
      : new CognitoAuthVerifier({
          userPoolId: requireEnv(env, 'COGNITO_USER_POOL_ID'),
          clientId: requireEnv(env, 'COGNITO_CLIENT_ID'),
        }));

  // Never fall back to localhost origins in Lambda when ALLOWED_ORIGINS is empty.
  const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS, []);

  return createApp({
    generation: awsGeneration(env),
    authVerifier,
    storyStore,
    mediaStore,
    allowedOrigins,
    publicApiOrigin: env.PUBLIC_API_ORIGIN?.trim() || undefined,
    mediaBucketName,
    mediaUrlTtlSeconds: parsePositiveIntEnv(env.MEDIA_URL_TTL_SECONDS),
    publicMediaRedirectTtlSeconds: parsePositiveIntEnv(
      env.PUBLIC_MEDIA_REDIRECT_TTL_SECONDS,
    ),
    uploadUrlTtlSeconds: parsePositiveIntEnv(env.UPLOAD_URL_TTL_SECONDS),
    now,
    logger,
  });
}

export function createLambdaHandler(
  env: LambdaEnv = process.env,
  deps: LambdaAppDependencies = {},
): LambdaHandler {
  return handle(createLambdaApp(env, deps));
}

let cachedDefaultHandler: LambdaHandler | null = null;

export const handler: LambdaHandler = (event, lambdaContext) => {
  if (!cachedDefaultHandler) {
    cachedDefaultHandler = createLambdaHandler(process.env);
  }
  return cachedDefaultHandler(event, lambdaContext);
};
