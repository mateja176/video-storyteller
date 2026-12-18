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
      });

      const result = runChecker(dir);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Unexpected service worker registration/);
    } finally {
      cleanupDir(dir);
    }
  });

  it('rejects stale Workbox files without modifying build output', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-34-'));
    try {
      const name = 'precache-manifest.1234abcd.js';
      writeFixture(dir, {
        'index.html': '<script type="module" src="/static/main.js"></script>',
        'static/main.js': 'console.log("ok");',
      });
      expect(runChecker(dir).status).toBe(0);
      writeFixture(dir, { [name]: 'self.__precacheManifest = [];' });
      expect(runChecker(dir).status).not.toBe(0);
      expect(fs.existsSync(path.join(dir, name))).toBe(true);
    } finally {
      cleanupDir(dir);
    }
  });

  it('rejects service workers and preserves source-map and Firebase checks', () => {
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

  it.each([
    'isomorphic-fetch',
    'node-fetch',
    'cross-fetch',
    'fbjs/lib/fetch',
    'whatwg-fetch',
  ])('rejects fetch-chain reference (%s) in a production chunk', token => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-45-'));
    try {
      writeFixture(dir, {
        'index.html': '<script type="module" src="/static/main.js"></script>',
        'static/main.js': `const pkg = "${token}"; console.log(pkg);`,
      });
      const result = runChecker(dir);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Unexpected fetch-chain reference/);
    } finally {
      cleanupDir(dir);
    }
  });
});
