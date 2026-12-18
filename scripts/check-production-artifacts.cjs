const {
  existsSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');

const PRECACHE_MANIFEST_RE = /^precache-manifest\.[a-f0-9]+\.js$/i;
const FORBIDDEN_SW_ARTIFACT_RE =
  /^(?:service-worker\.js|precache-manifest(?:\.[a-f0-9]+)?\.js|.*workbox.*)$/i;
const FORBIDDEN_MANIFEST_REF_RE =
  /(?:^|\/)(?:service-worker\.js|precache-manifest(?:\.[a-f0-9]+)?\.js|.*workbox.*)$/i;

const isGeneratedCraServiceWorker = (content) =>
  content.includes('Welcome to your Workbox-powered service worker!') &&
  content.includes('workbox.precaching.precacheAndRoute');

const isGeneratedCraPrecacheManifest = (content) =>
  content.includes(
    'self.__precacheManifest = (self.__precacheManifest || []).concat(',
  );

const pruneGeneratedCraWorkboxArtifacts = (buildDir = 'build') => {
  const removed = new Set();

  for (const entry of readdirSync(buildDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;

    const fullPath = join(buildDir, entry.name);
    if (
      entry.name === 'service-worker.js' &&
      isGeneratedCraServiceWorker(readFileSync(fullPath, 'utf8'))
    ) {
      unlinkSync(fullPath);
      removed.add(entry.name);
    } else if (
      PRECACHE_MANIFEST_RE.test(entry.name) &&
      isGeneratedCraPrecacheManifest(readFileSync(fullPath, 'utf8'))
    ) {
      unlinkSync(fullPath);
      removed.add(entry.name);
    }
  }

  const manifestPath = join(buildDir, 'asset-manifest.json');
  if (removed.size > 0 && existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest && manifest.files && typeof manifest.files === 'object') {
      const nextFiles = Object.fromEntries(
        Object.entries(manifest.files).filter(
          ([key, value]) =>
            !removed.has(key.replace(/^\/+/, '')) &&
            !(typeof value === 'string' && removed.has(value.replace(/^\/+/, ''))),
        ),
      );
      writeFileSync(
        manifestPath,
        `${JSON.stringify({ ...manifest, files: nextFiles }, null, 2)}\n`,
        'utf8',
      );
    }
  }
};

const verifyProductionArtifacts = (buildDir = 'build') => {
  const manifestPath = join(buildDir, 'asset-manifest.json');
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    for (const [key, value] of Object.entries(manifest.files || {})) {
      if (
        FORBIDDEN_MANIFEST_REF_RE.test(key) ||
        (typeof value === 'string' && FORBIDDEN_MANIFEST_REF_RE.test(value))
      ) {
        throw new Error(
          `Unexpected service worker manifest entry in ${manifestPath}: ${key}`,
        );
      }
    }
  }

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

if (require.main === module) {
  const buildDir = process.argv[2] || 'build';
  pruneGeneratedCraWorkboxArtifacts(buildDir);
  verifyProductionArtifacts(buildDir);
}

module.exports = {
  pruneGeneratedCraWorkboxArtifacts,
  verifyProductionArtifacts,
};
