import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const CHECKER_SCRIPT = path.resolve(
  __dirname,
  '..',
  'scripts',
  'check-production-artifacts.cjs',
);

const CRA_SW_STUB =
  '// Welcome to your Workbox-powered service worker!\nworkbox.precaching.precacheAndRoute([]);';
const CRA_PRECACHE_STUB =
  'self.__precacheManifest = (self.__precacheManifest || []).concat([]);';
const PRECACHE_NAME = 'precache-manifest.bddeedce391902e593d9e31e89d0b8d9.js';

const writeFixture = (
  dir: string,
  files: Record<string, string>,
): void => {
  Object.entries(files).forEach(([rel, content]) => {
    const fullPath = path.join(dir, rel);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  });
};

const cleanupDir = (dir: string): void => {
  fs.readdirSync(dir).forEach((entry) => {
    const fullPath = path.join(dir, entry);
    if (fs.lstatSync(fullPath).isDirectory()) {
      cleanupDir(fullPath);
    } else {
      fs.unlinkSync(fullPath);
    }
  });
  fs.rmdirSync(dir);
};

const runChecker = (dir: string) =>
  spawnSync(process.execPath, [CHECKER_SCRIPT, dir], { encoding: 'utf8' });

describe('production artifact checker', () => {
  it.each([
    'https://www.paypal.com/sdk/js?client-id=fixture',
    'https://js.stripe.com/v3/',
    '%REACT_APP_DRIFT_ID%',
  ])('rejects obsolete or unconfigured integrations in HTML (%s)', value => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-30-'));
    try {
      writeFixture(dir, { 'index.html': `<script src="${value}"></script>` });
      const result = runChecker(dir);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Unexpected integration in production HTML/);
    } finally {
      cleanupDir(dir);
    }
  });

  it('rejects the remote DevTools bridge in a production chunk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-29-'));
    try {
      writeFixture(dir, {
        'static/js/main.chunk.js': 'const source = "@devtools-page";',
      });
      const result = runChecker(dir);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Unexpected remote DevTools bridge/);
    } finally {
      cleanupDir(dir);
    }
  });

  it('rejects built scripts that register a service worker', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-26-'));
    try {
      writeFixture(dir, {
        'index.html': '<!doctype html><div id="root"></div>',
        'static/js/main.chunk.js':
          'navigator.serviceWorker.register("/service-worker.js");',
        'service-worker.js': CRA_SW_STUB,
        [PRECACHE_NAME]: CRA_PRECACHE_STUB,
        'asset-manifest.json': JSON.stringify({
          files: {
            'index.html': '/index.html',
            'service-worker.js': '/service-worker.js',
            [PRECACHE_NAME]: `/${PRECACHE_NAME}`,
          },
        }),
      });

      const result = runChecker(dir);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Unexpected service worker registration/);
    } finally {
      cleanupDir(dir);
    }
  });

  it('prunes generated CRA Workbox artifacts and manifest entries while keeping SPA files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-26-'));
    try {
      writeFixture(dir, {
        'index.html': '<!doctype html><div id="root"></div>',
        'static/js/main.chunk.js': 'console.log("ok");',
        'service-worker.js': CRA_SW_STUB,
        [PRECACHE_NAME]: CRA_PRECACHE_STUB,
        'asset-manifest.json': JSON.stringify({
          files: {
            'index.html': '/index.html',
            'main.js': '/static/js/main.chunk.js',
            'service-worker.js': '/service-worker.js',
            [PRECACHE_NAME]: `/${PRECACHE_NAME}`,
          },
        }),
      });

      const result = runChecker(dir);
      expect(result.status).toBe(0);
      expect(fs.existsSync(path.join(dir, 'service-worker.js'))).toBe(false);
      expect(fs.existsSync(path.join(dir, PRECACHE_NAME))).toBe(false);

      const manifest = JSON.parse(
        fs.readFileSync(path.join(dir, 'asset-manifest.json'), 'utf8'),
      );
      expect(manifest.files).toEqual({
        'index.html': '/index.html',
        'main.js': '/static/js/main.chunk.js',
      });
    } finally {
      cleanupDir(dir);
    }
  });

  it('rejects non-CRA service workers and preserves source-map and Firebase checks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-26-'));
    try {
      writeFixture(dir, {
        'index.html': '<!doctype html><div id="root"></div>',
        'static/js/main.chunk.js': 'console.log("ok");',
        'service-worker.js': 'self.addEventListener("fetch", () => {});',
      });
      const swResult = runChecker(dir);
      expect(swResult.status).not.toBe(0);
      expect(swResult.stderr).toMatch(/Unexpected service worker artifact/);

      fs.unlinkSync(path.join(dir, 'service-worker.js'));
      writeFixture(dir, { 'static/js/main.chunk.js.map': '{}' });
      expect(runChecker(dir).status).not.toBe(0);

      fs.unlinkSync(path.join(dir, 'static/js/main.chunk.js.map'));
      writeFixture(dir, { 'static/js/main.chunk.js': 'import "firebase/auth";' });
      expect(runChecker(dir).status).not.toBe(0);
    } finally {
      cleanupDir(dir);
    }
  });
});
