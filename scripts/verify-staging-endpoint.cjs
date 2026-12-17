const stagingOrigin = 'https://video-storyteller-dev.web.app';
const stagingEndpoint = /^https:\/\/[a-z]+(?:-[a-z]+)+[0-9]+-video-storyteller-dev\.cloudfunctions\.net\/iconfinderSearch$/;

async function verifyStagingEndpoint(endpoint) {
  if (!endpoint || endpoint !== endpoint.trim() || !stagingEndpoint.test(endpoint)) {
    throw new Error('Set REACT_APP_ICONFINDER_SEARCH_URL to the HTTPS iconfinderSearch trigger for video-storyteller-dev.');
  }

  const url = new URL(endpoint);
  url.searchParams.set('query', 'sun');
  const preflight = await fetch(url, {
    method: 'OPTIONS',
    headers: {
      Origin: stagingOrigin,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'Authorization',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  await preflight.body?.cancel();
  if (preflight.status !== 204 ||
      preflight.headers.get('access-control-allow-origin') !== stagingOrigin ||
      !preflight.headers.get('access-control-allow-methods')?.split(/\s*,\s*/).includes('GET') ||
      !preflight.headers.get('access-control-allow-headers')?.toLowerCase().split(/\s*,\s*/).includes('authorization')) {
    throw new Error(`Staging IconFinder preflight failed (HTTP ${preflight.status}).`);
  }

  const anonymous = await fetch(url, {
    headers: { Origin: stagingOrigin },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  await anonymous.body?.cancel();
  if (anonymous.status !== 401 ||
      anonymous.headers.get('access-control-allow-origin') !== stagingOrigin) {
    throw new Error(`Staging IconFinder anonymous request failed (HTTP ${anonymous.status}, expected 401 with staging CORS).`);
  }
}

if (require.main === module) {
  verifyStagingEndpoint(process.env.REACT_APP_ICONFINDER_SEARCH_URL).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = verifyStagingEndpoint;
