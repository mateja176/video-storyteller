const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

const FORBIDDEN_SW_ARTIFACT_RE =
  /^(?:service-worker\.js|precache-manifest(?:\.[a-f0-9]+)?\.js|.*workbox.*)$/i;
const FORBIDDEN_FETCH_CHAIN_RE =
  /isomorphic-fetch|node-fetch|cross-fetch|fbjs\/lib\/fetch|whatwg-fetch/i;

const verifyProductionArtifacts = (buildDir = 'build') => {
  for (const entry of readdirSync(buildDir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;

    const path = join(entry.parentPath, entry.name);
    if (/\.map$/i.test(entry.name)) {
      throw new Error(`Unexpected source map in the production build: ${path}`);
    }
    if (FORBIDDEN_SW_ARTIFACT_RE.test(entry.name)) {
      throw new Error(
        `Unexpected service worker artifact in the production build: ${path}`,
      );
    }
    if (/\.(?:js|css|html)$/i.test(entry.name)) {
      const content = readFileSync(path, 'utf8');
      if (/[#@]\s*sourceMappingURL\s*=/.test(content)) {
        throw new Error(
          `Unexpected source map reference in the production build: ${path}`,
        );
      }
      if (
        /\.html$/i.test(entry.name) &&
        /%REACT_APP_[A-Z0-9_]+%|(?:www\.paypal\.com\/sdk\/js|js\.stripe\.com\/v3\/)/i.test(content)
      ) {
        throw new Error('Unexpected integration in production HTML: ' + path);
      }
      if (/@devtools-(?:page|extension)\b/.test(content)) {
        throw new Error('Unexpected remote DevTools bridge in ' + path);
      }
      if (/\.js$/i.test(entry.name) && /firebase\/auth|rxfire/i.test(content)) {
        throw new Error(
          `Unexpected legacy Firebase/RxFire reference in the production build: ${path}`,
        );
      }
      if (/\.js$/i.test(entry.name)) {
        const fetchMatch = content.match(FORBIDDEN_FETCH_CHAIN_RE);
        if (fetchMatch) {
          throw new Error(
            `Unexpected fetch-chain reference (${fetchMatch[0]}) in the production build: ${path}`,
          );
        }
      }
      if (
        /\.(?:js|html)$/i.test(entry.name) &&
        (/\bserviceWorker\s*\.\s*register\s*\(/.test(content) ||
          /service-worker\.js/i.test(content))
      ) {
        throw new Error(
          `Unexpected service worker registration in the production build: ${path}`,
        );
      }
    }
  }
};

verifyProductionArtifacts(process.argv[2]);
