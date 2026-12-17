const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { access, readFile } = require('node:fs/promises');
const { createServer } = require('node:net');
const { homedir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const PROJECT_ID = 'demo-video-storyteller';
const FIRESTORE_JAR = 'cloud-firestore-emulator-v1.11.2.jar';
const HOST = '127.0.0.1';
const ROOT = resolve(__dirname, '..');

function parseArgs(argv) {
  let configPath;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config') {
      configPath = argv[i + 1];
      if (!configPath) {
        throw new Error('--config requires a file path');
      }
      i += 1;
    } else {
      throw new Error(`Unexpected argument: ${argv[i]}`);
    }
  }
  return { configPath: configPath ? resolve(configPath) : undefined };
}

async function getFreePort() {
  const server = createServer();
  server.listen(0, HOST);
  await once(server, 'listening');
  const { port } = server.address();
  await promisify(server.close.bind(server))();
  return port;
}

async function ensureFirestoreJar() {
  const cacheDir =
    process.env.FIREBASE_EMULATORS_PATH ||
    join(homedir(), '.cache/firebase/emulators');
  const jarPath = join(cacheDir, FIRESTORE_JAR);
  try {
    await access(jarPath);
    return jarPath;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const cli = join(ROOT, 'node_modules/.bin/firebase');
  const setup = spawn(cli, ['setup:emulators:firestore'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  const [code, signal] = await once(setup, 'exit');
  if (code !== 0) {
    throw new Error(
      `firebase setup:emulators:firestore failed (${signal || code})`,
    );
  }
  await access(jarPath);
  return jarPath;
}

async function resolveFirestoreRules(configPath) {
  if (!configPath) return join(ROOT, 'firestore.rules');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  if (config.firestore && config.firestore.rules) {
    return resolve(dirname(configPath), config.firestore.rules);
  }
  return join(ROOT, 'firestore.rules');
}

async function waitForHttp(url, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (response.body) await response.body.cancel();
      if (response.ok) return;
    } catch (error) {
      if (
        error.name !== 'TimeoutError' &&
        (!error.cause || error.cause.code !== 'ECONNREFUSED')
      ) {
        throw error;
      }
    }
    await delay(250, undefined, { signal });
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch (error) {
    if (error.code === 'ESRCH') return;
    throw error;
  }
  const grace = new AbortController();
  const timedOut = await Promise.race([
    exited.then(() => false),
    delay(5000, true, { signal: grace.signal, ref: false }),
  ]);
  grace.abort();
  if (timedOut) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    await exited;
  }
}

async function main() {
  const { configPath } = parseArgs(process.argv.slice(2));
  const [jarPath, firestoreRules, firestorePort] = await Promise.all([
    ensureFirestoreJar(),
    resolveFirestoreRules(configPath),
    getFreePort(),
  ]);

  const stop = new AbortController();
  let cleaningUp = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => stop.abort(new Error(`Interrupted by ${sig}`)));
  }

  const firestore = spawn(
    'java',
    [
      '-Duser.language=en',
      '-jar',
      jarPath,
      '--host',
      HOST,
      '--port',
      String(firestorePort),
      '--rules',
      firestoreRules,
    ],
    { cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const firestoreLogs = [];
  const captureLog = (chunk) => {
    firestoreLogs.push(chunk.toString());
    if (firestoreLogs.length > 50) firestoreLogs.shift();
  };
  firestore.stdout.on('data', captureLog);
  firestore.stderr.on('data', captureLog);
  await once(firestore, 'spawn');
  firestore.on('exit', (code, signal) => {
    if (!cleaningUp) {
      stop.abort(
        new Error(
          `Firestore emulator exited (${signal || code})\n${firestoreLogs.join(
            '',
          )}`,
        ),
      );
    }
  });

  try {
    await waitForHttp(`http://${HOST}:${firestorePort}/`, 30000, stop.signal);
    const storageCli = join(
      ROOT,
      'tools/storage-emulator/node_modules/.bin/firebase',
    );
    const args = [
      'emulators:exec',
      '--only',
      'storage',
      '--project',
      PROJECT_ID,
    ];
    if (configPath) {
      args.push('--config', configPath);
    }
    args.push('node --test scripts/testMediaAccess.js');

    const env = {
      ...process.env,
      FIRESTORE_EMULATOR_HOST: `${HOST}:${firestorePort}`,
    };
    delete env.GOOGLE_APPLICATION_CREDENTIALS;
    delete env.FIREBASE_TOKEN;

    const runner = spawn(storageCli, args, {
      cwd: ROOT,
      env,
      stdio: 'inherit',
    });
    const abortRunner = () => runner.kill('SIGTERM');
    stop.signal.addEventListener('abort', abortRunner, { once: true });
    const [code, signal] = await once(runner, 'exit');
    stop.signal.removeEventListener('abort', abortRunner);
    if (signal) {
      process.exitCode = 1;
    } else if (code !== 0) {
      process.exitCode = code;
    }
  } finally {
    cleaningUp = true;
    await stopChild(firestore);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
