const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} = require('node:fs/promises');
const { createServer: createHttpServer } = require('node:http');
const { createServer } = require('node:net');
const { homedir, tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { parseEnv, promisify } = require('node:util');
const { makeAudioFixture } = require('./audio-fixture.cjs');
const { makeAccount, storyFlow } = require('./story-flow.cjs');

const exec = promisify(execFile);
const root = resolve(__dirname, '../..');
const host = '127.0.0.1';
const appPort = 3211;
const firestorePort = 8211;
const origin = `http://${host}:${appPort}`;
const firestoreOrigin = `http://${host}:${firestorePort}`;
const stop = new AbortController();
let cleaningUp = false;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => stop.abort(new Error(`Interrupted by ${signal}`)));
}

async function startAudioServer(wav, corsOrigin) {
  const server = createHttpServer((req, res) => {
    const baseHeaders = {
      'access-control-allow-origin': corsOrigin,
      'accept-ranges': 'bytes',
      'content-type': 'audio/wav',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...baseHeaders,
        'access-control-allow-headers': 'range',
        'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      });
      res.end();
      return;
    }
    const total = wav.length;
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2]
          ? Math.min(Number(match[2]), total - 1)
          : total - 1;
        if (start >= total || start > end) {
          res.writeHead(416, {
            ...baseHeaders,
            'content-range': `bytes */${total}`,
          });
          res.end();
          return;
        }
        const chunk = wav.subarray(start, end + 1);
        res.writeHead(206, {
          ...baseHeaders,
          'content-range': `bytes ${start}-${end}/${total}`,
          'content-length': String(chunk.length),
        });
        res.end(req.method === 'HEAD' ? undefined : chunk);
        return;
      }
    }
    res.writeHead(200, {
      ...baseHeaders,
      'content-length': String(total),
    });
    res.end(req.method === 'HEAD' ? undefined : wav);
  });
  server.listen(0, host);
  await once(server, 'listening');
  const { port } = server.address();
  return {
    url: `http://${host}:${port}/tone.wav`,
    close: () => promisify(server.close.bind(server))(),
  };
}

async function checkPort(port) {
  const socket = createServer().listen(port, host);
  await once(socket, 'listening');
  await promisify(socket.close.bind(socket))();
}

async function launch(children, name, command, args, options) {
  const child = spawn(command, args, {
    ...options,
    detached: true,
    stdio: 'inherit',
  });
  await once(child, 'spawn');
  children.push(child);
  child.on('exit', (code, signal) => {
    if (!cleaningUp) {
      stop.abort(new Error(`${name} exited (${signal || code})`));
    }
  });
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
  const cache =
    process.env.FIREBASE_EMULATORS_PATH ||
    join(homedir(), '.cache/firebase/emulators');
  const jar = join(cache, 'cloud-firestore-emulator-v1.11.2.jar');
  const artifacts = resolve(
    process.env.BROWSER_ARTIFACTS || 'coverage/browser',
  );
  const env = parseEnv(await readFile(join(root, '.env.test'), 'utf8'));
  await access(jar);
  await Promise.all([checkPort(appPort), checkPort(firestorePort)]);
  const temp = await mkdtemp(join(tmpdir(), 'video-storyteller-browser-'));
  const children = [];
  const session = `video-storyteller-${process.pid}`;
  let browserStarted = false;
  let audioServer = null;
  const runCli = (args, options) =>
    exec(cli, [`-s=${session}`, ...args], {
      cwd: temp,
      timeout: 180000,
      ...options,
    });
  try {
    await mkdir(artifacts, { recursive: true });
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

    await launch(
      children,
      'Firestore emulator',
      'java',
      [
        '-jar',
        jar,
        '--host',
        host,
        '--port',
        String(firestorePort),
        '--rules',
        join(root, 'firestore.rules'),
      ],
      { cwd: temp },
    );
    await waitForHttp(firestoreOrigin, 30000);

    // npm scripts put the project's transitive npm 6 ahead of the host npm.
    const npm = process.env.npm_execpath || 'npm';
    await launch(children, 'CRA dev server', npm, ['start'], {
      cwd: root,
      env: {
        ...process.env,
        ...env,
        HOST: host,
        PORT: String(appPort),
        BROWSER: 'none',
        CI: 'true',
        REACT_APP_BROWSER_TEST: 'true',
      },
    });
    await waitForHttp(origin, 300000);

    browserStarted = true;
    await runCli(['open', '--config=playwright.json'], { signal: stop.signal });
    const { duration: audioDuration, wav } = makeAudioFixture();
    audioServer = await startAudioServer(wav, origin);
    const options = {
      origin,
      firestoreOrigin,
      artifacts,
      apiKey: env.REACT_APP_FIREBASE_CONFIG_API_KEY,
      storageBucket: env.REACT_APP_FIREBASE_CONFIG_STORAGE_BUCKET,
      account: makeAccount(env.REACT_APP_FIREBASE_CONFIG_PROJECT_ID),
      audioFixture: { duration: audioDuration, url: audioServer.url },
    };
    await writeFile(
      join(temp, 'scenario.js'),
      `async page => (${storyFlow.toString()})(page, ${JSON.stringify(
        options,
      )})\n`,
    );
    const { stdout, stderr } = await runCli(
      ['--raw', 'run-code', '--filename=scenario.js'],
      {
        signal: stop.signal,
      },
    );
    process.stderr.write(stderr);
    if (!stdout.trim().endsWith('VS-1 browser scenario passed"')) {
      process.stdout.write(stdout);
      throw new Error('Playwright did not report a passing scenario');
    }
    console.log(JSON.parse(stdout));
  } finally {
    cleaningUp = true;
    if (browserStarted)
      await runCli(['close'], { timeout: 10000 }).catch(console.error);
    if (audioServer) await audioServer.close().catch(console.error);
    await Promise.all(children.reverse().map(stopChild));
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  if (error.stdout) process.stdout.write(error.stdout);
  if (error.stderr) process.stderr.write(error.stderr);
  console.error(stop.signal.reason || error);
  process.exitCode = 1;
});
