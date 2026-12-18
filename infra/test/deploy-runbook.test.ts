import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

const guide = readFileSync(join(__dirname, '../../../docs/aws-deploy.md'), 'utf8');
const helpers = [...guide.matchAll(/^\w+\(\) \{\n[\s\S]*?^\}$/gm)]
  .map(([body]) => body)
  .join('\n');

const setup = `
set -u
export STAGE=prod STACK=VideoStoryteller-prod ACCOUNT_ID=123456789012 REGION=us-east-1
export AWS_REGION=$REGION AWS_DEFAULT_REGION=$REGION CDK_DEFAULT_REGION=$REGION CDK_DEFAULT_ACCOUNT=$ACCOUNT_ID
export XDG_STATE_HOME=$PWD
export DEPLOY_STATE_DIR=$PWD/video-storyteller/$ACCOUNT_ID/$REGION/$STAGE
export OUTPUTS_FILE=$DEPLOY_STATE_DIR/outputs.json RELEASE_ARCHIVE_DIR=$DEPLOY_STATE_DIR/releases
base=arn:aws:secretsmanager:$REGION:$ACCOUNT_ID:secret:video-storyteller/$STAGE
GOOGLE_SECRET_ARN=$base/google-oauth-AbCd12
ICONFINDER_SECRET_ARN=$base/iconfinder-XyZ456
caller=$ACCOUNT_ID
fail=none
mkdir -p infra build/static
touch build/index.html
aws() {
  if [[ $1 == sts ]]; then echo "$caller"; return; fi
  echo "$2 $3" >&2
  [[ $fail != "$2:$3" ]]
}
npx() { echo "$2" >&2; [[ $fail != "$2" ]]; }
load_stack_outputs() { FRONTEND_BUCKET=bucket DIST_ID=dist; [[ $fail != outputs ]]; }
`;

function run(command: string, success: boolean, expected: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), 'deploy-guide-'));
  try {
    // Bash suppresses errexit inside functions used as conditions.
    const result = spawnSync('bash', ['-c', helpers + '\n' + setup + '\n' + command + ' || exit 1'], {
      cwd, env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, success ? 0 : 1, result.stderr);
    assert.doesNotMatch(result.stderr, /command not found|unbound variable|syntax error/);
    const calls = (result.stderr + result.stdout).split('\n')
      .filter(line => /^(synth$|deploy$|sync |cp |create-invalidation |create-secret )/.test(line));
    assert.deepEqual(calls, expected, result.stderr + result.stdout);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

it('deploys only after synthesis with the expected secrets', () => {
  run('deploy_stack', true, ['synth', 'deploy']);
  run('fail=synth; deploy_stack', false, ['synth']);
});

for (const [name, change] of Object.entries({
  caller: 'caller=111111111111',
  stage: 'GOOGLE_SECRET_ARN=${GOOGLE_SECRET_ARN/prod/dev}',
  region: 'GOOGLE_SECRET_ARN=${GOOGLE_SECRET_ARN/us-east-1/us-west-2}',
  account: 'GOOGLE_SECRET_ARN=${GOOGLE_SECRET_ARN/123456789012/111111111111}',
  suffix: 'ICONFINDER_SECRET_ARN=${ICONFINDER_SECRET_ARN%-*}',
  duplicate: 'ICONFINDER_SECRET_ARN=$GOOGLE_SECRET_ARN',
  swapped: 'tmp=$GOOGLE_SECRET_ARN; GOOGLE_SECRET_ARN=$ICONFINDER_SECRET_ARN; ICONFINDER_SECRET_ARN=$tmp',
})) {
  it('blocks synthesis and deployment on invalid ' + name, () => {
    run(change + '; deploy_stack', false, []);
  });
}

it('stops publishing at the first failed prerequisite or upload', () => {
  const calls = ['sync build/static', 'sync build', 'cp build/index.html', 'create-invalidation --distribution-id'];
  run('publish_frontend_dir build', true, calls);
  run('caller=111111111111; publish_frontend_dir build', false, []);
  run('fail=outputs; publish_frontend_dir build', false, []);
  for (const [index, call] of calls.slice(0, 3).entries()) {
    run('fail=' + call.replace(' ', ':') + '; publish_frontend_dir build', false, calls.slice(0, index + 1));
  }
});

it('propagates a failed secret upload and removes the temporary file', () => {
  run(`verify_aws_target || exit 2
    fail=create-secret:--region
    if create_oauth_secret name description <<< $'fixture-id\\nfixture-secret'; then exit 2; fi
    if compgen -G "$DEPLOY_STATE_DIR/secret.*" >/dev/null; then exit 2; fi
    true`, true, ['create-secret --region']);
});
