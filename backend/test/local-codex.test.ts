import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startLocalServer } from '../src/localServer.ts';
import type { MediaItem } from '../src/contract.ts';

it('isolates local Codex jobs, resolves thread images and rejects unsafe outputs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'story-codex-test-'));
  const original = process.env;
  process.env = {
    ...original,
    PATH: dir + ':' + original.PATH,
    CODEX_HOME: dir,
    LOCAL_IMAGE_GENERATION: 'codex',
    LOCAL_IMAGE_GENERATION_FIXTURE: 'false',
    OPENAI_API_KEY: 'must-not-be-inherited',
  };
  t.after(async () => {
    process.env = original;
    await rm(dir, { recursive: true, force: true });
  });
  await assert.rejects(startLocalServer({ host: '0.0.0.0' }), /loopback/);
  await assert.rejects(
    startLocalServer({ allowedOrigins: ['http://localhost.example.org'] }),
    /loopback/,
  );
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  await writeFile(join(dir, 'test.png'), png);
  await writeFile(
    join(dir, 'codex'),
    `#!/usr/bin/env node
const fs=require('node:fs');
const path=require('node:path');
const args=process.argv.slice(2);
const root=process.env.CODEX_HOME;
const input=fs.readFileSync(0,'utf8');
if(process.env.OPENAI_API_KEY || !args.includes('read-only') || !args.includes('--ephemeral') || !args.includes('--ignore-user-config') || args.includes('a fox'))process.exit(5);
if(input.includes('a fox')){
  const until=Date.now()+10000;
  while(!fs.existsSync(path.join(root,'release')) && Date.now()<until)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
}
if(input.includes('fail process'))process.exit(7);
if(args.includes('--image')){
  const reference=args[args.indexOf('--image')+1];
  if(!fs.readFileSync(reference).equals(fs.readFileSync(path.join(root,'test.png'))))process.exit(8);
}
fs.appendFileSync(path.join(root,'calls'),JSON.stringify({cwd:process.cwd(),ref:args.includes('--image')})+'\\n');
const thread_id=require('node:crypto').randomUUID();
const dest=path.join(root,'generated_images',thread_id);
fs.mkdirSync(dest,{recursive:true});
if(input.includes('symlink'))fs.symlinkSync(path.join(root,'test.png'),path.join(dest,'result.png'));
else if(!input.includes('no output'))fs.copyFileSync(path.join(root,'test.png'),path.join(dest,'result.png'));
console.log(JSON.stringify({type:'thread.started',thread_id}));
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:path.join(root,'test.png')}}));
console.log(JSON.stringify({type:'turn.completed'}));
`,
    { mode: 0o700 },
  );
  const server = await startLocalServer({
    host: '127.0.0.1',
    port: 0,
    allowedOrigins: ['http://localhost:3000'],
  });
  t.after(() => server.close());
  const call = (uid: string, path = '', body?: unknown) =>
    fetch(server.apiOrigin + '/api/image-generation' + path, {
      headers: {
        Authorization:
          'Bearer ' +
          server.authVerifier.mintToken({
            uid,
            email: null,
            displayName: null,
            photoURL: null,
            phoneNumber: null,
          }).token,
        'Content-Type': 'application/json',
      },
      method: body ? 'POST' : 'GET',
      body: JSON.stringify(body),
    });
  const submit = (prompt: string, referenceAssetId?: string) => ({
    requestId: randomUUID(),
    prompt,
    referenceAssetId,
    style: 'storybook',
    transparent: true,
  });
  const waitForJob = async (id: string) => {
    for (let n = 0; n < 200; n++) {
      const result = (await (await call('a', '/' + id)).json()) as {
        status: string;
        item?: MediaItem;
      };
      if (result.status !== 'queued' && result.status !== 'running')
        return result;
      await delay(25);
    }
    throw Error('Timed out');
  };
  const request = submit('a fox');
  assert.equal((await call('a', '', request)).status, 202);
  assert.equal((await call('a', '', request)).status, 202);
  assert.equal((await call('b', '', submit('other'))).status, 409);
  await writeFile(join(dir,'release'),'');
  const job = await waitForJob(request.requestId);
  assert.equal(job.status, 'completed');
  assert.deepEqual(
    Buffer.from(await (await fetch(job.item!.downloadUrl)).arrayBuffer()),
    png,
  );
  const edit = submit('new pose', job.item!.id);
  assert.equal((await call('b', '', edit)).status, 404);
  assert.equal((await call('a', '', edit)).status, 202);
  assert.equal((await waitForJob(edit.requestId)).status, 'completed');
  const calls = (await readFile(join(dir, 'calls'), 'utf8'))
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
  assert.deepEqual(
    calls.map((c) => c.ref),
    [false, true],
  );
  for (const c of calls)
    await assert.rejects(readFile(c.cwd), { code: 'ENOENT' });
  for (const prompt of ['no output', 'symlink', 'fail process']) {
    const bad = submit(prompt);
    await call('a', '', bad);
    assert.equal((await waitForJob(bad.requestId)).status, 'failed');
  }
});
