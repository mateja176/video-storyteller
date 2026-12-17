const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, mkdtemp, open, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { deflateSync } = require('node:zlib');
const { makeAudioFixture } = require('./audio-fixture.cjs');
const { storyFlow } = require('./story-flow.cjs');

const exec = promisify(execFile);
const root = resolve(__dirname, '../..');
const host = '127.0.0.1';
const stop = new AbortController();
let cleaningUp = false;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => stop.abort(new Error(`Interrupted by ${signal}`)));
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function makePngFixture(width = 64, height = 64) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < width; x += 1) {
      const pixel = rowStart + 1 + x * 3;
      const border = x < 8 || y < 8 || x >= width - 8 || y >= height - 8;
      raw[pixel] = border ? 37 : 255;
      raw[pixel + 1] = border ? 99 : 255;
      raw[pixel + 2] = border ? 235 : 255;
    }
  }

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function createSparseFile(filePath, sizeBytes) {
  const handle = await open(filePath, 'w');
  try {
    await handle.truncate(sizeBytes);
  } finally {
    await handle.close();
  }
}

async function getFreePort() {
  const server = createServer();
  server.listen(0, host);
  await once(server, 'listening');
  const { port } = server.address();
  await promisify(server.close.bind(server))();
  return port;
}

async function launch(children, name, command, args, options) {
  const child = spawn(command, args, {
    ...options,
    detached: true,
    stdio: options.stdio || 'inherit',
  });
  await once(child, 'spawn');
  children.push(child);
  child.on('exit', (code, signal) => {
    if (!cleaningUp) {
      stop.abort(new Error(`${name} exited (${signal || code})`));
    }
  });
  return child;
}

async function startLocalBackend(children, appOrigin) {
  const child = await launch(
    children,
    'Local AWS backend',
    process.execPath,
    [join(root, 'backend/src/localServer.ts')],
    {
      cwd: root,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        ...process.env,
        HOST: host,
        PORT: '0',
        AUTH_MODE: 'local',
        NODE_ENV: 'development',
        ALLOWED_ORIGINS: appOrigin,
        LOCAL_ICONFINDER_FIXTURE: 'true',
      },
    },
  );

  const readyInfo = await new Promise((resolveReady, rejectReady) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      rejectReady(new Error('Timed out waiting for local AWS backend startup'));
    }, 30000);

    const onAbort = () => {
      cleanup();
      rejectReady(
        stop.signal.reason || new Error('Aborted waiting for local backend'),
      );
    };

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex === -1) return;
      const line = buffer.slice(0, newlineIndex).trim();
      const rest = buffer.slice(newlineIndex + 1);
      cleanup();
      if (rest) process.stdout.write(rest);
      child.stdout.pipe(process.stdout);
      try {
        const parsed = JSON.parse(line);
        if (!parsed.ready || !parsed.apiOrigin) {
          rejectReady(
            new Error(`Unexpected local backend startup payload: ${line}`),
          );
          return;
        }
        resolveReady(parsed);
      } catch (error) {
        rejectReady(
          new Error(`Invalid local backend startup JSON "${line}": ${error}`),
        );
      }
    };

    const onClose = () => {
      cleanup();
      rejectReady(
        new Error(
          `Local backend closed stdout before ready (output: ${buffer})`,
        ),
      );
    };

    const cleanup = () => {
      clearTimeout(timer);
      stop.signal.removeEventListener('abort', onAbort);
      child.stdout.off('data', onData);
      child.stdout.off('close', onClose);
    };

    stop.signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', onData);
    child.stdout.on('close', onClose);
  });

  return readyInfo;
}

async function waitForHttp(url, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    stop.signal.throwIfAborted();
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch (error) {
      if (error.name !== 'TimeoutError' && error.cause?.code !== 'ECONNREFUSED')
        throw error;
    }
    await delay(500, undefined, { signal: stop.signal });
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  process.kill(-child.pid, 'SIGTERM');
  const grace = new AbortController();
  const timedOut = await Promise.race([
    exited.then(() => false),
    delay(5000, true, { signal: grace.signal, ref: false }),
  ]);
  grace.abort();
  if (timedOut) {
    process.kill(-child.pid, 'SIGKILL');
    await exited;
  }
}

async function main() {
  const cli = process.env.PLAYWRIGHT_CLI || 'playwright-cli';
  const chromium = process.env.CHROMIUM || '/snap/bin/chromium';
  const artifacts = process.env.BROWSER_ARTIFACTS
    ? resolve(process.env.BROWSER_ARTIFACTS)
    : resolve('coverage/browser');

  const appPort = await getFreePort();
  const origin = `http://${host}:${appPort}`;
  const temp = await mkdtemp(join(tmpdir(), 'video-storyteller-browser-'));
  // Keep file-input fixtures under the workspace so Snap Chromium can read them.
  const fixtureDir = join(root, 'coverage', `browser-fixtures-${process.pid}`);
  const children = [];
  const session = `video-storyteller-${process.pid}`;
  let browserStarted = false;

  const runCli = (args, options) =>
    exec(cli, [`-s=${session}`, ...args], {
      cwd: temp,
      timeout: 240000,
      ...options,
    });

  try {
    await mkdir(artifacts, { recursive: true });
    await mkdir(fixtureDir, { recursive: true });

    const { duration: audioDuration, wav } = makeAudioFixture();
    const validImage = join(fixtureDir, 'scene.png');
    const emptyImage = join(fixtureDir, 'empty.png');
    const oversizedImage = join(fixtureDir, 'oversized.png');
    const unsupportedFile = join(fixtureDir, 'unsupported.txt');
    const validAudio = join(fixtureDir, 'browser-test-tone.wav');
    const emptyAudio = join(fixtureDir, 'empty.wav');

    await Promise.all([
      writeFile(validImage, makePngFixture(64, 64)),
      writeFile(emptyImage, Buffer.alloc(0)),
      createSparseFile(oversizedImage, 20 * 1024 * 1024 + 1),
      writeFile(unsupportedFile, Buffer.from('plain text payload', 'utf8')),
      writeFile(validAudio, wav),
      writeFile(emptyAudio, Buffer.alloc(0)),
    ]);

    const config = {
      browser: {
        browserName: 'chromium',
        isolated: true,
        launchOptions: {
          executablePath: chromium,
          args: [
            '--disable-background-networking',
            '--proxy-server=http://127.0.0.1:9',
          ],
        },
        contextOptions: {
          viewport: { width: 1440, height: 1000 },
          serviceWorkers: 'block',
          permissions: ['clipboard-read', 'clipboard-write'],
        },
      },
    };
    await writeFile(join(temp, 'playwright.json'), JSON.stringify(config));

    const { apiOrigin, iconfinderOrigin } = await startLocalBackend(
      children,
      origin,
    );

    // npm scripts put the project's transitive npm 6 ahead of the host npm.
    const npm = process.env.npm_execpath || 'npm';
    await launch(children, 'CRA dev server', npm, ['start'], {
      cwd: root,
      env: {
        ...process.env,
        HOST: host,
        PORT: String(appPort),
        BROWSER: 'none',
        CI: 'true',
        REACT_APP_API_URL: apiOrigin,
        REACT_APP_AUTH_MODE: 'local',
        REACT_APP_COGNITO_DOMAIN: '',
        REACT_APP_COGNITO_CLIENT_ID: '',
        REACT_APP_COGNITO_REDIRECT_URI: '',
        REACT_APP_LOG_ROCKET_ID: '',
        REACT_APP_MIXPANEL_TOKEN: '',
        REACT_APP_STRIPE_PUB: '',
        REACT_APP_DISQUS_SHORTNAME: '',
        REACT_APP_GOOGLE_API_KEY: '',
      },
    });
    await waitForHttp(origin, 300000);

    browserStarted = true;
    await runCli(['open', '--config=playwright.json'], { signal: stop.signal });

    const options = {
      origin,
      apiOrigin,
      iconfinderOrigin,
      artifacts,
      audioDuration,
      fixtures: {
        validImage,
        emptyImage,
        oversizedImage,
        unsupportedFile,
        validAudio,
        emptyAudio,
      },
    };
    await writeFile(
      join(temp, 'scenario.js'),
      `async page => (${storyFlow.toString()})(page, ${JSON.stringify(
        options,
      )})\n`,
    );

    const { stdout, stderr } = await runCli(
      ['run-code', '--filename=scenario.js'],
      {
        signal: stop.signal,
      },
    );
    process.stderr.write(stderr);
    const resultMatch = /### Result\r?\n([\s\S]*?)(?:\r?\n### |$)/.exec(stdout);
    const rawResult = resultMatch ? resultMatch[1].trim() : '';
    if (!rawResult.endsWith('AWS-5 browser suite passed"')) {
      process.stdout.write(stdout);
      throw new Error('Playwright did not report a passing AWS-5 scenario');
    }
    console.log(JSON.parse(rawResult));
  } finally {
    cleaningUp = true;
    if (browserStarted)
      await runCli(['close'], { timeout: 10000 }).catch(console.error);
    await Promise.all(children.reverse().map(stopChild));
    await rm(fixtureDir, { recursive: true, force: true });
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  if (error.stdout) process.stdout.write(error.stdout);
  if (error.stderr) process.stderr.write(error.stderr);
  console.error(stop.signal.reason || error);
  process.exitCode = 1;
});
