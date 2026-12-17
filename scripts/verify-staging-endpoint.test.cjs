const assert = require('node:assert/strict');
const { test } = require('node:test');
const verifyStagingEndpoint = require('./verify-staging-endpoint.cjs');

const endpoint = 'https://europe-west1-video-storyteller-dev.cloudfunctions.net/iconfinderSearch';
const stagingOrigin = 'https://video-storyteller-dev.web.app';
const preflightHeaders = {
  'access-control-allow-origin': stagingOrigin,
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type',
};

test('rejects invalid staging settings before sending a request', async ({ mock }) => {
  const fetch = mock.method(globalThis, 'fetch', () => assert.fail('unexpected request'));
  for (const invalid of [
    undefined,
    '',
    endpoint.replace('-dev', ''),
    endpoint.replace('video-storyteller-dev', 'another-project'),
    endpoint.replace('https:', 'http:'),
    endpoint.replace('https://', 'https://example.net@'),
    endpoint.replace('.net/', '.net.example.org/'),
    endpoint.replace('.net/', '.net:443/'),
    endpoint.replace('iconfinderSearch', 'token'),
    `${endpoint}?query=x`,
    `${endpoint}#fragment`,
    `${endpoint}\n`,
  ]) {
    await assert.rejects(verifyStagingEndpoint(invalid), /video-storyteller-dev/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('requires staging CORS and authentication without sending credentials', async ({ mock }) => {
  const fetch = mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url.href, `${endpoint}?query=sun`);
    assert.equal(options.redirect, 'error');
    if (options.method === 'OPTIONS') {
      assert.deepEqual(options.headers, {
        Origin: stagingOrigin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization',
      });
      return new Response(null, { status: 204, headers: preflightHeaders });
    }
    assert.deepEqual(options.headers, { Origin: stagingOrigin });
    return new Response(null, { status: 401, headers: preflightHeaders });
  });
  await verifyStagingEndpoint(endpoint);
  assert.equal(fetch.mock.callCount(), 2);
});

test('stops when the trigger is missing, CORS fails, or anonymous search succeeds', async ({ mock }) => {
  const fetch = mock.method(globalThis, 'fetch', () => new Response(null, { status: 404 }));
  await assert.rejects(verifyStagingEndpoint(endpoint), /HTTP 404/);
  assert.equal(fetch.mock.callCount(), 1);

  fetch.mock.mockImplementation(() => new Response(null, { status: 204 }));
  await assert.rejects(verifyStagingEndpoint(endpoint), /preflight failed/);
  assert.equal(fetch.mock.callCount(), 2);

  fetch.mock.mockImplementation((_url, { method }) => new Response(null, {
    status: method === 'OPTIONS' ? 204 : 200,
    headers: preflightHeaders,
  }));
  await assert.rejects(verifyStagingEndpoint(endpoint), /HTTP 200, expected 401/);
  assert.equal(fetch.mock.callCount(), 4);
});
