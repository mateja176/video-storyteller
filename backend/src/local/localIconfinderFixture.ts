import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type IconfinderFixtureFaultMode =
  | 'none'
  | 'token_500'
  | 'token_timeout'
  | 'token_invalid_json'
  | 'search_401_once'
  | 'search_500'
  | 'search_timeout'
  | 'search_invalid_json';

export interface RecordedFixtureCall {
  method: string;
  path: string;
  query: Record<string, string>;
  authorization?: string;
  body?: string;
}

export interface LocalIconfinderFixtureOptions {
  host?: string;
  port?: number;
  clientId?: string;
  clientSecret?: string;
}

export interface LocalIconfinderFixture {
  server: Server;
  origin: string;
  tokenUrl: string;
  searchUrl: string;
  clientId: string;
  clientSecret: string;
  calls: RecordedFixtureCall[];
  setFaultMode(mode: IconfinderFixtureFaultMode): void;
  reset(): void;
  close(): Promise<void>;
}

// Minimal valid 1x1 opaque blue PNG (68 bytes).
const FIXTURE_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC',
  'base64',
);

function buildFixtureSvg(label: string): string {
  const safe = label.replace(/[^a-zA-Z0-9 _-]/g, '').slice(0, 24) || 'icon';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" rx="24" fill="#2563eb"/><text x="128" y="138" text-anchor="middle" fill="#ffffff" font-family="sans-serif" font-size="28">${safe}</text></svg>`;
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function buildCatalog(origin: string, query: string) {
  const slug = encodeURIComponent(query.trim().toLowerCase() || 'icon');
  const names = [
    `${query}-primary`,
    `${query}-outline`,
    `${query}-badge`,
    `${query}-flat`,
    `${query}-minimal`,
  ];

  return names.map((name, index) => {
    const id = 1000 + index;
    const pngUrl = `${origin}/assets/${slug}-${id}.png`;
    const svgUrl = `${origin}/assets/${slug}-${id}.svg`;
    return {
      icon_id: id,
      tags: [query.toLowerCase(), name.toLowerCase(), 'commercial'],
      is_icon_glyph: false,
      is_premium: false,
      is_purchased: false,
      type: 'vector',
      published_at: '2026-01-01T00:00:00.000Z',
      containers: [{ format: 'svg', download_url: svgUrl }],
      styles: [{ name: 'Flat', identifier: 'flat' }],
      categories: [{ name: 'Objects', identifier: 'objects' }],
      prices: [
        {
          currency: 'USD',
          price: 0,
          license: {
            license_id: 1,
            name: 'Free for commercial use',
            scope: 'commercial',
            url: 'https://www.iconfinder.com/licenses',
          },
        },
      ],
      raster_sizes: [
        {
          size: 256,
          size_width: 256,
          size_height: 256,
          formats: [
            {
              format: 'png',
              preview_url: pngUrl,
              download_url: pngUrl,
            },
          ],
        },
        {
          size: 512,
          size_width: 512,
          size_height: 512,
          formats: [
            {
              format: 'png',
              preview_url: pngUrl,
              download_url: pngUrl,
            },
          ],
        },
      ],
      vector_sizes: [
        {
          size: 512,
          size_width: 512,
          size_height: 512,
          target_sizes: [[512, 512]],
          formats: [{ format: 'svg', download_url: svgUrl }],
        },
      ],
    };
  });
}

export async function startLocalIconfinderFixture(
  options: LocalIconfinderFixtureOptions = {},
): Promise<LocalIconfinderFixture> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const clientId = options.clientId ?? 'local-iconfinder-client-id';
  const clientSecret = options.clientSecret ?? 'local-iconfinder-client-secret';

  const calls: RecordedFixtureCall[] = [];
  let faultMode: IconfinderFixtureFaultMode = 'none';
  let tokenCounter = 0;
  let activeAccessToken = '';
  let search401Consumed = false;
  let origin = '';

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', origin || 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams.entries()) {
      query[k] = v;
    }

    if (method === 'GET' && url.pathname.startsWith('/assets/')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');
      if (url.pathname.endsWith('.png')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Content-Length', String(FIXTURE_PNG_BYTES.byteLength));
        res.end(FIXTURE_PNG_BYTES);
        return;
      }
      if (url.pathname.endsWith('.svg')) {
        const svg = Buffer.from(
          buildFixtureSvg(url.pathname.slice('/assets/'.length, -4)),
          'utf8',
        );
        res.statusCode = 200;
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Content-Length', String(svg.byteLength));
        res.end(svg);
        return;
      }
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    const body = method === 'POST' ? await readRequestBody(req) : undefined;
    calls.push({
      method,
      path: url.pathname,
      query,
      authorization:
        typeof req.headers.authorization === 'string'
          ? req.headers.authorization
          : undefined,
      body,
    });

    if (method === 'POST' && url.pathname === '/oauth2/token') {
      if (faultMode === 'token_timeout') {
        return;
      }
      if (faultMode === 'token_500') {
        sendJson(res, 500, {
          error: 'server_error',
          client_secret: clientSecret,
        });
        return;
      }
      if (faultMode === 'token_invalid_json') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain');
        res.end('not-json');
        return;
      }

      const params = new URLSearchParams(body ?? '');
      if (
        params.get('grant_type') !== 'jwt_bearer' ||
        params.get('client_id') !== clientId ||
        params.get('client_secret') !== clientSecret
      ) {
        sendJson(res, 401, { error: 'invalid_client' });
        return;
      }

      tokenCounter += 1;
      activeAccessToken = `fixture-oauth-token-${tokenCounter}`;
      sendJson(res, 200, {
        access_token: activeAccessToken,
        expires_in: 3600,
        token_type: 'JWT',
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/icons/search') {
      if (faultMode === 'search_timeout') {
        return;
      }
      if (faultMode === 'search_500') {
        sendJson(res, 500, {
          error: 'upstream_failure',
          access_token: activeAccessToken,
          client_secret: clientSecret,
        });
        return;
      }
      if (faultMode === 'search_invalid_json') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain');
        res.end('invalid-json');
        return;
      }
      if (faultMode === 'search_401_once' && !search401Consumed) {
        search401Consumed = true;
        sendJson(res, 401, { error: 'expired_token' });
        return;
      }

      const expectedAuth = `JWT ${activeAccessToken}`;
      if (!activeAccessToken || req.headers.authorization !== expectedAuth) {
        sendJson(res, 401, { error: 'invalid_token' });
        return;
      }

      const q = url.searchParams.get('query') ?? '';
      const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;
      const count = Number.parseInt(url.searchParams.get('count') ?? '10', 10) || 10;
      const catalog = buildCatalog(origin, q);
      const sliced = catalog.slice(offset, offset + count);

      sendJson(res, 200, {
        icons: sliced,
        total_count: catalog.length,
      });
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  origin = `http://${host}:${address.port}`;

  return {
    server,
    origin,
    tokenUrl: `${origin}/oauth2/token`,
    searchUrl: `${origin}/icons/search`,
    clientId,
    clientSecret,
    calls,
    setFaultMode(mode: IconfinderFixtureFaultMode) {
      faultMode = mode;
      search401Consumed = false;
    },
    reset() {
      calls.length = 0;
      faultMode = 'none';
      search401Consumed = false;
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
