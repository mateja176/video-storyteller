import {
  GetSecretValueCommand,
  SecretsManagerClient,
  type GetSecretValueCommandOutput,
} from '@aws-sdk/client-secrets-manager';
import type {
  IconfinderCredentials,
  IconfinderCredentialsProvider,
  SafeLogger,
} from '../ports.ts';

export const DEFAULT_SECRET_CACHE_TTL_MS = 5 * 60 * 1000;

export interface SecretsManagerClientLike {
  send(command: GetSecretValueCommand): Promise<unknown>;
}

export interface SecretsManagerIconfinderOptions {
  secretArn?: string;
  client?: SecretsManagerClientLike;
  cacheTtlMs?: number;
  now?: () => number;
  logger?: SafeLogger;
}

interface CachedCredentials {
  value: IconfinderCredentials;
  expiresAtMs: number;
}

function parseSecretPayload(
  output: GetSecretValueCommandOutput,
): IconfinderCredentials | null {
  let raw: string | null = null;
  if (typeof output.SecretString === 'string') {
    raw = output.SecretString;
  } else if (output.SecretBinary instanceof Uint8Array) {
    raw = Buffer.from(output.SecretBinary).toString('utf8');
  }

  if (!raw || !raw.trim()) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const clientId =
    typeof record.clientId === 'string' ? record.clientId.trim() : '';
  const clientSecret =
    typeof record.clientSecret === 'string' ? record.clientSecret.trim() : '';
  if (!clientId || !clientSecret) {
    return null;
  }

  return { clientId, clientSecret };
}

export class SecretsManagerIconfinderCredentialsProvider
  implements IconfinderCredentialsProvider
{
  private readonly secretArn: string | null;
  private readonly client: SecretsManagerClientLike | null;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly logger?: SafeLogger;

  private cached: CachedCredentials | null = null;
  private inFlight: Promise<IconfinderCredentials | null> | null = null;

  constructor(options: SecretsManagerIconfinderOptions = {}) {
    const trimmedArn = options.secretArn?.trim() ?? '';
    this.secretArn = trimmedArn.length > 0 ? trimmedArn : null;
    this.client = this.secretArn
      ? (options.client ?? new SecretsManagerClient({}))
      : null;
    this.cacheTtlMs =
      typeof options.cacheTtlMs === 'number' &&
      Number.isFinite(options.cacheTtlMs) &&
      options.cacheTtlMs > 0
        ? options.cacheTtlMs
        : DEFAULT_SECRET_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger;
  }

  async getCredentials(): Promise<IconfinderCredentials | null> {
    if (!this.secretArn || !this.client) {
      return null;
    }

    const currentMs = this.now();
    if (this.cached && this.cached.expiresAtMs > currentMs) {
      return this.cached.value;
    }

    if (!this.inFlight) {
      this.inFlight = this.fetchAndCache().finally(() => {
        this.inFlight = null;
      });
    }

    return this.inFlight;
  }

  private async fetchAndCache(): Promise<IconfinderCredentials | null> {
    if (!this.secretArn || !this.client) {
      return null;
    }

    let output: GetSecretValueCommandOutput;
    try {
      output = (await this.client.send(
        new GetSecretValueCommand({ SecretId: this.secretArn }),
      )) as GetSecretValueCommandOutput;
    } catch {
      this.logger?.({
        event: 'iconfinder_secret_fetch_failed',
        reason: 'secrets_manager_error',
      });
      return null;
    }

    const credentials = parseSecretPayload(output);
    if (!credentials) {
      this.logger?.({
        event: 'iconfinder_secret_invalid',
        reason: 'empty_or_malformed_secret',
      });
      return null;
    }

    this.cached = {
      value: credentials,
      expiresAtMs: this.now() + this.cacheTtlMs,
    };
    return credentials;
  }
}
