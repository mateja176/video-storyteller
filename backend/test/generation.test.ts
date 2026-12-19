import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startLocalServer } from '../src/localServer.ts';
import { awsGeneration, documentClient } from '../src/aws/generation.ts';
import { generate, runJob } from '../src/imageWorker.ts';
import { SQSClient } from '@aws-sdk/client-sqs';
import {
  TransactWriteCommand,
  GetCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

const input = {
  requestId: randomUUID(),
  prompt: 'a fox',
  transparent: true,
  style: 'storybook' as const,
};
for (const enabled of [false, true]) {
  it(
    'protects private image jobs with generation ' + (enabled ? 'on' : 'off'),
    async (t) => {
      const server = await startLocalServer({ generationFixture: enabled });
      t.after(() => server.close());
      const url = server.apiOrigin + '/api/image-generation';
      const call = (uid: string, path = '', body?: unknown) =>
        fetch(url + path, {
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
      assert.equal((await fetch(url)).status, 401);
      assert.deepEqual(await (await call('a')).json(), { enabled });
      const res = await call('a', '', input);
      assert.equal(res.status, enabled ? 202 : 503);
      if (!enabled) return;
      assert.equal(
        (await call('a', '', { ...input, prompt: ' ' })).status,
        400,
      );
      assert.equal((await call('a', '', { ...input, owner: 'b' })).status, 400);
      const path = '/' + input.requestId;
      assert.equal((await call('b', path)).status, 404);
      for (let i = 0; i < 50; i++) {
        const job = (await (await call('a', path)).json()) as {
          status: string;
          item: { id: string; mediaRef: string; downloadUrl: string };
        };
        if (job.status === 'queued') {
          await delay(10);
          continue;
        }
        assert.equal(job.status, 'completed');
        assert.equal(job.item.mediaRef, 'media://image/' + job.item.id);
        assert.equal((await fetch(job.item.downloadUrl)).status, 200);
        assert.equal((await call('a', '', input)).status, 202);
        assert.equal(
          (
            await server.mediaStore.listReady({
              ownerId: 'a',
              kind: 'image',
              downloadUrlTtlSeconds: 60,
            })
          ).length,
          1,
        );
        const edit = {
          ...input,
          requestId: randomUUID(),
          referenceAssetId: job.item.id,
        };
        assert.equal((await call('b', '', edit)).status, 404);
        assert.equal((await call('a', '', edit)).status, 202);
        return;
      }
      assert.fail('Job never completed');
    },
  );
}

it('reserves both quotas atomically and enqueues a request only once', async () => {
  const env = {
    TABLE_NAME: 'test',
    IMAGE_GENERATION_QUEUE_URL: 'local',
    IMAGE_GENERATION_DAILY_USER_LIMIT: '2',
    IMAGE_GENERATION_DAILY_BUDGET_CENTS: '100',
    IMAGE_GENERATION_MAX_COST_CENTS: '40',
  };
  const db = documentClient(),
    queue = new SQSClient({});
  assert.equal(
    awsGeneration({ ...env, IMAGE_GENERATION_MAX_COST_CENTS: '0' }, db, queue),
    undefined,
  );
  let sent = 0;
  let exists = false;
  db.send = (async (command: TransactWriteCommand | GetCommand) => {
    if (command instanceof GetCommand)
      return {
        Item:
          command.input.Key?.SK === input.requestId
            ? { status: 'queued' }
            : undefined,
      };
    const ops = command.input.TransactItems!;
    assert.equal(ops.length, 3);
    assert.equal(ops[0]?.Put?.ConditionExpression, 'attribute_not_exists(PK)');
    assert.equal(ops[1]?.Update?.ExpressionAttributeValues?.[':remaining'], 1);
    assert.equal(ops[2]?.Update?.ExpressionAttributeValues?.[':remaining'], 60);
    if (exists)
      throw Object.assign(Error(), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{}, { Code: 'ConditionalCheckFailed' }],
      });
    exists = true;
    return {};
  }) as typeof db.send;
  queue.send = (async () => {
    sent++;
    return {};
  }) as typeof queue.send;
  const api = awsGeneration(env, db, queue)!;
  assert.deepEqual(await api.submit('author', input), { status: 'queued' });
  assert.equal(
    ((await api.submit('author', input)) as { status: string }).status,
    'queued',
  );
  assert.equal(
    await api.submit('author', { ...input, requestId: randomUUID() }),
    'limit',
  );
  assert.equal(sent, 1);
});

it('claims a queued job once and records provider failure without a paid retry', async () => {
  const db = documentClient();
  let state = 'queued',
    calls = 0;
  db.send = (async (command: UpdateCommand) => {
    const op = command.input;
    if (op.ReturnValues === 'ALL_OLD') {
      assert.match(op.ConditionExpression!, /:queued/);
      if (state !== 'queued')
        throw Object.assign(Error(), {
          name: 'ConditionalCheckFailedException',
        });
      state = 'running';
      return { Attributes: { data: input } };
    }
    state = op.ExpressionAttributeValues?.[':status'];
    return {};
  }) as typeof db.send;
  const execute = async () => {
    calls++;
    throw Error('provider failure');
  };
  await Promise.all(
    [1, 2].map(() => runJob(db, 'table', 'author', input.requestId, execute)),
  );
  assert.equal(state, 'failed');
  assert.equal(calls, 1);
});

it('sends one bounded PNG generation or multipart edit to the provider', async () => {
  for (const ref of [undefined, new Blob(['fixture'], { type: 'image/png' })]) {
    const bytes = await generate(
      input,
      'fixture',
      ref,
      async (url, options) => {
        assert.equal(
          url,
          'https://api.openai.com/v1/images/' + (ref ? 'edits' : 'generations'),
        );
        assert.equal(options?.redirect, 'error');
        const body = options?.body;
        if (body instanceof FormData)
          assert.ok(body.get('image') instanceof Blob);
        const params =
          body instanceof FormData
            ? Object.fromEntries(body)
            : JSON.parse(String(body));
        assert.equal(params.background, 'transparent');
        assert.equal(params.size, '1024x1024');
        assert.equal(params.output_format, 'png');
        assert.match(params.prompt, /a fox/);
        return Response.json({ data: [{ b64_json: 'YWJj' }] });
      },
    );
    assert.equal(bytes.toString(), 'abc');
  }
});
