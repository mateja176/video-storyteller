import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { serve, type ServerType } from '@hono/node-server';
import { createApp } from './app.ts';
import {
  DEFAULT_LOCAL_ALLOWED_ORIGINS,
  parseAllowedOrigins,
} from './http.ts';
import {
  LocalAuthVerifier,
  LocalMediaStore,
  LocalStoryStore,
  registerLocalAuthRoutes,
} from './local/index.ts';

import { localGeneration } from './local/generation.ts';
export interface StartLocalServerOptions {
  generationFixture?: boolean;
  host?: string;
  port?: number;
  allowedOrigins?: readonly string[];
  mediaUrlTtlSeconds?: number;
  publicMediaRedirectTtlSeconds?: number;
  uploadUrlTtlSeconds?: number;
  mediaBucketName?: string;
  authMode?: string;
  nodeEnv?: string;
}

export interface RunningLocalServer {
  server: ServerType;
  apiOrigin: string;
  port: number;
  storyStore: LocalStoryStore;
  mediaStore: LocalMediaStore;
  authVerifier: LocalAuthVerifier;
  close(): Promise<void>;
}

export async function startLocalServer(
  options: StartLocalServerOptions = {},
): Promise<RunningLocalServer> {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const authMode = options.authMode ?? process.env.AUTH_MODE ?? 'local';
  if (nodeEnv === 'production') {
    throw new Error(
      'localServer.ts cannot run with NODE_ENV=production. Use the AWS Lambda entrypoint.',
    );
  }
  if (authMode !== 'local') {
    throw new Error(
      `Unsupported AUTH_MODE "${authMode}" for localServer.ts; expected "local".`,
    );
  }

  const host = options.host ?? process.env.HOST ?? '127.0.0.1';
  const requestedPort =
    options.port ??
    (process.env.PORT !== undefined ? Number.parseInt(process.env.PORT, 10) : 0);
  const allowedOrigins =
    options.allowedOrigins ??
    parseAllowedOrigins(process.env.ALLOWED_ORIGINS, DEFAULT_LOCAL_ALLOWED_ORIGINS);

  const fixture = options.generationFixture ??
    process.env.LOCAL_IMAGE_GENERATION_FIXTURE === 'true';
  const codex = options.generationFixture === undefined && !fixture &&
    process.env.LOCAL_IMAGE_GENERATION === 'codex';
  if (codex && (host !== '127.0.0.1' || allowedOrigins.some(origin =>
    !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)))) {
    throw Error('Local Codex requires 127.0.0.1 and loopback browser origins.');
  }

  const storyStore = new LocalStoryStore();
  let boundOrigin = `http://${host}`;
  const mediaStore = new LocalMediaStore({
    baseUrl: () => boundOrigin,
  });
  const authVerifier = new LocalAuthVerifier();

  const app = createApp({
    authVerifier,
    storyStore,
    mediaStore,
    allowedOrigins,
    publicApiOrigin: () => boundOrigin,
    mediaBucketName: options.mediaBucketName ?? process.env.MEDIA_BUCKET_NAME,
    mediaUrlTtlSeconds: options.mediaUrlTtlSeconds,
    publicMediaRedirectTtlSeconds: options.publicMediaRedirectTtlSeconds,
    uploadUrlTtlSeconds: options.uploadUrlTtlSeconds,
    generation: fixture || codex
      ? localGeneration(mediaStore, fixture ? 'fixture' : 'codex')
      : undefined,
  });

  // Mount local-only endpoints strictly outside createApp().
  registerLocalAuthRoutes(app, authVerifier);
  mediaStore.mountRoutes(app, { allowedOrigins });

  const server = await new Promise<ServerType>((resolve, reject) => {
    const httpServer = serve(
      {
        fetch: app.fetch,
        hostname: host,
        port: Number.isFinite(requestedPort) ? requestedPort : 0,
      },
      (info: AddressInfo) => {
        boundOrigin = `http://${host}:${info.port}`;
        mediaStore.setBaseUrl(boundOrigin);
        resolve(httpServer);
      },
    );
    httpServer.once('error', reject);
  });

  const address = server.address() as AddressInfo;

  return {
    server,
    apiOrigin: boundOrigin,
    port: address.port,
    storyStore,
    mediaStore,
    authVerifier,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });

      mediaStore.cleanup();
    },
  };
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const running = await startLocalServer();
  console.log(
    JSON.stringify({
      ready: true,
      apiOrigin: running.apiOrigin,
      port: running.port,
      authMode: 'local',
    }),
  );

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await running.close();
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });
}
