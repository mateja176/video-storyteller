# AWS Deployment Runbook

This runbook deploys the `video-storyteller` serverless AWS stack (`infra/`) and the production SPA bundle behind CloudFront.

- **Default CloudFront hostname:** The first deployment uses the default CloudFront hostname (`https://<distribution>.cloudfront.net`). `infra/lib/video-storyteller-stack.ts` does not manage custom CloudFront aliases or ACM certificates; do not attach manual aliases in the AWS Console because subsequent CDK deploys overwrite them.
- **No production service worker:** Production builds do not register a service worker, so direct `/api/*` browser navigations reach CloudFront and rollbacks take effect as soon as CloudFront invalidation finishes.

## 1. Prerequisites and Environment Pinning

Required tools and external accounts:

- Node.js 24 (`24.24.0` in `.nvmrc`), npm 11+, AWS CLI v2, `jq`, and `curl`.
- AWS CLI credentials targeting the intended AWS account.
- A Google Cloud project with a configured OAuth Consent Screen (published, or with tester Google accounts added under **Test users**; otherwise Google returns `403 access_denied`) and an OAuth 2.0 **Web application** client.

From the repository root, install dependencies and compile the CDK app:

```bash
npm ci --ignore-scripts
npm --prefix backend ci
npm --prefix infra ci
npm --prefix infra run build
```

Pin the target stage, stack name, AWS account, AWS region, and private target-scoped state paths once. Export all AWS and CDK account/region variables so CLI commands, Secrets Manager, bootstrap, synth, deploy, and rollback target the same environment (`infra/bin/app.ts` reads `CDK_DEFAULT_ACCOUNT` and `CDK_DEFAULT_REGION`):

```bash
export STAGE=prod # "prod" or "dev"
export STACK="VideoStoryteller-${STAGE}"
export ACCOUNT_ID="<12-DIGIT-ACCOUNT-ID>"
export REGION="<AWS-REGION>" # e.g. us-east-1

export AWS_REGION="$REGION"
export AWS_DEFAULT_REGION="$REGION"
export CDK_DEFAULT_ACCOUNT="$ACCOUNT_ID"
export CDK_DEFAULT_REGION="$REGION"

export DEPLOY_STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/video-storyteller/${ACCOUNT_ID}/${REGION}/${STAGE}"
export OUTPUTS_FILE="${DEPLOY_STATE_DIR}/outputs.json"
export RELEASE_ARCHIVE_DIR="${DEPLOY_STATE_DIR}/releases"
```

Define and run the fail-closed target guard before creating secrets, bootstrapping, synthesizing, deploying, or rolling back:

```bash
verify_aws_target() {
  [[ "${STAGE:-}" == "dev" || "${STAGE:-}" == "prod" ]] || {
    echo "STAGE must be 'dev' or 'prod'." >&2
    return 1
  }
  [[ "${STACK:-}" == "VideoStoryteller-${STAGE}" ]] || {
    echo "STACK must equal VideoStoryteller-${STAGE}." >&2
    return 1
  }
  [[ "${ACCOUNT_ID:-}" =~ ^[0-9]{12}$ ]] || {
    echo "ACCOUNT_ID must be a 12-digit AWS account ID." >&2
    return 1
  }
  [[ "${REGION:-}" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]] || {
    echo "REGION must be a valid AWS region (for example, us-east-1)." >&2
    return 1
  }
  [[ "${AWS_REGION:-}" == "$REGION" && "${AWS_DEFAULT_REGION:-}" == "$REGION" \
    && "${CDK_DEFAULT_ACCOUNT:-}" == "$ACCOUNT_ID" && "${CDK_DEFAULT_REGION:-}" == "$REGION" ]] || {
    echo "Exported AWS and CDK account/region variables must match ACCOUNT_ID and REGION." >&2
    return 1
  }
  local expected_state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/video-storyteller/${ACCOUNT_ID}/${REGION}/${STAGE}"
  [[ "${DEPLOY_STATE_DIR:-}" == "$expected_state_dir" \
    && "${OUTPUTS_FILE:-}" == "${expected_state_dir}/outputs.json" \
    && "${RELEASE_ARCHIVE_DIR:-}" == "${expected_state_dir}/releases" ]] || {
    echo "State and archive paths must match ${expected_state_dir}." >&2
    return 1
  }
  (umask 077 && mkdir -p "$DEPLOY_STATE_DIR" "$RELEASE_ARCHIVE_DIR") || return 1
  chmod 700 "$DEPLOY_STATE_DIR" "$RELEASE_ARCHIVE_DIR" || return 1
  local caller_account
  caller_account=$(aws sts get-caller-identity --region "$REGION" --query Account --output text) || {
    echo "Failed to resolve AWS caller identity in ${REGION}." >&2
    return 1
  }
  [[ "$caller_account" == "$ACCOUNT_ID" ]] || {
    echo "AWS account mismatch: expected ${ACCOUNT_ID}, got ${caller_account}." >&2
    return 1
  }
}

verify_aws_target
```

Bootstrap CDK once per AWS account and region:

```bash
verify_aws_target && (cd infra && npx cdk bootstrap "aws://${ACCOUNT_ID}/${REGION}")
```

## 2. Create Prepopulated Secrets Before Deployment

Create and populate the Google OAuth secret in `$REGION` **before** deploying the stack.

- **Do not use CDK-generated placeholder secrets.** `GoogleIdentityProvider` resolves `{{resolve:secretsmanager:...}}` only at CloudFormation create/update time. Updating a placeholder secret afterward with `aws secretsmanager put-secret-value` does not update Cognito (Google sign-in fails with `invalid_client`), and `GoogleOAuthSecretArn` is not exported as a stack output.
- **Keep secret values out of command history, process arguments, logs, and Git.** Never pass `--secret-string '{"clientId":...}'` on the command line or store credentials in the repository.

Define the secret helper and ARN guard. The helper reads credentials silently via stdin, writes JSON into a `0600` temporary file inside `$DEPLOY_STATE_DIR`, uploads via `file://`, and deletes the file on exit:

```bash
create_oauth_secret() {
  local name="$1" description="$2"
  (
    set -euo pipefail
    umask 077
    [[ -d "${DEPLOY_STATE_DIR:-}" ]] || {
      echo "DEPLOY_STATE_DIR does not exist; run verify_aws_target first." >&2
      exit 1
    }
    local client_id client_secret secret_file arn

    IFS= read -r -p "Client ID for ${name}: " client_id || exit 1
    IFS= read -rs -p "Client secret for ${name}: " client_secret || exit 1
    printf '\n' >&2

    [[ -n "$client_id" && -n "$client_secret" ]] || {
      echo "Both clientId and clientSecret are required for ${name}." >&2
      exit 1
    }

    secret_file=$(mktemp "${DEPLOY_STATE_DIR}/secret.XXXXXX") || exit 1
    trap 'rm -f -- "$secret_file"' EXIT

    printf '%s\n%s' "$client_id" "$client_secret" \
      | jq -Rs 'split("\n") | {clientId: .[0], clientSecret: .[1]}' > "$secret_file" || exit 1

    arn=$(aws secretsmanager create-secret \
      --region "$REGION" \
      --name "$name" \
      --description "$description" \
      --secret-string "file://${secret_file}" \
      --query ARN \
      --output text) || exit 1

    printf '%s\n' "$arn"
  )
}

verify_secret_arn() {
  local label="$1" arn="${2:-}"
  local name
  case "$label" in
    GOOGLE_SECRET_ARN) name=google-oauth ;;
    *) return 1 ;;
  esac
  local pattern="^arn:aws[a-z-]*:secretsmanager:${REGION}:${ACCOUNT_ID}:secret:video-storyteller/${STAGE}/${name}-[A-Za-z0-9]{6}$"
  [[ "$arn" =~ $pattern ]] || {
    echo "${label} must identify video-storyteller/${STAGE}/${name} in ${ACCOUNT_ID}/${REGION}." >&2
    return 1
  }
}
```

Use the exact Google secret name below. The deployment guard checks the account, region, stage, provider and six-character ARN suffix. If a secret already exists, retrieve its complete ARN instead of recreating it.

```bash
verify_aws_target \
  && GOOGLE_SECRET_ARN=$(create_oauth_secret \
    "video-storyteller/${STAGE}/google-oauth" \
    "Google OAuth credentials for Cognito Hosted UI") \
  && verify_secret_arn GOOGLE_SECRET_ARN "$GOOGLE_SECRET_ARN"
```

### Optional image generation

Leave `OPENAI_SECRET_ARN` unset to deploy with uploads alone. The signed-in capabilities endpoint returns `{"enabled":false}`. No generation queue, worker or provider secret permission is created.

Before enabling paid calls, confirm model access and [current pricing](https://developers.openai.com/api/docs/pricing). Store a JSON object with the field `apiKey` in Secrets Manager under `video-storyteller/<stage>/openai`. Set `OPENAI_SECRET_ARN` to its full ARN. Never put the key in a CDK argument or browser variable.

Set positive integers for `DAILY_USER_LIMIT` (jobs per author), `DAILY_BUDGET_CENTS` (shared daily allowance in US cents) and `MAX_COST_CENTS` (conservative upper bound per job). Include prompt and reference input plus one 1024×1024 medium PNG from `gpt-image-2.6-flare`. Keep the same settings for synth, deployment and rollback. The allowance bounds reserved costs, not the provider invoice. Recheck the bound when prices change. Leave generation disabled without an approved allowance.

The API reserves both allowances atomically on submission by UTC date. Failed jobs retain their reservation. The queue contains only owner and job IDs. The worker removes the prompt from the job when it claims it and sends the description and optional reference to OpenAI. Job records expire after two days via DynamoDB TTL. Generated images follow the usual library retention rules. Removing the ARN and redeploying disables new jobs and deletes the queue. Drain pending jobs first.

## 3. Deploy the Infrastructure Stack

### Cognito Hosted UI Domain Prefix

Cognito Hosted UI domain prefixes are globally unique per region across all AWS accounts.

- By default, the stack derives an account-scoped prefix so different AWS accounts do not collide.
- To resolve a prefix collision, set `COGNITO_DOMAIN_PREFIX` so the deploy helper passes `-c cognitoDomainPrefix=<prefix>`. That override replaces the **entire** Hosted UI prefix.
- Always read `CognitoDomainUrl` from the stack outputs instead of reconstructing the URL from the prefix.
- If you set `COGNITO_DOMAIN_PREFIX`, keep the exact same value across every `cdk synth`, `cdk deploy`, and rollback so CloudFormation does not try to replace the Cognito User Pool Domain.

### Synthesize and Deploy

Define a reusable `deploy_stack` helper (also used for API rollbacks in Section 6) and deploy the stack, writing outputs to `$OUTPUTS_FILE`:

```bash
deploy_stack() {
  (
    set -euo pipefail
    umask 077
    verify_aws_target || exit 1
    verify_secret_arn GOOGLE_SECRET_ARN "$GOOGLE_SECRET_ARN" || exit 1

    local context_args=(
      -c "stage=${STAGE}"
      -c "googleOAuthSecretArn=${GOOGLE_SECRET_ARN}"
    )
    if [[ -n "${OPENAI_SECRET_ARN:-}" ]]; then
      context_args+=(-c "openAiSecretArn=$OPENAI_SECRET_ARN" -c "dailyUserLimit=${DAILY_USER_LIMIT:?}" -c "dailyBudgetCents=${DAILY_BUDGET_CENTS:?}" -c "maxCostCents=${MAX_COST_CENTS:?}")
    fi
    if [[ -n "${COGNITO_DOMAIN_PREFIX:-}" ]]; then
      context_args+=(-c "cognitoDomainPrefix=${COGNITO_DOMAIN_PREFIX}")
    fi

    (cd infra && npx cdk synth "$STACK" "${context_args[@]}" >/dev/null) || exit 1
    (cd infra && npx cdk deploy "$STACK" "${context_args[@]}" --outputs-file "$OUTPUTS_FILE")
  )
}

deploy_stack
```

### Extract Stack Outputs (Fail-Closed)

Never read `jq -r` without checking for missing keys or `null`, which silently corrupts frontend builds and S3 destinations. Validate all required outputs before exporting any variable:

```bash
require_output() {
  local key="$1" value
  value=$(jq -er --arg stack "$STACK" --arg key "$key" '.[$stack][$key] // empty' "$OUTPUTS_FILE") || {
    echo "Missing stack output: ${STACK}.${key}" >&2
    return 1
  }
  [[ -n "$value" && "$value" != "null" ]] || {
    echo "Invalid stack output: ${STACK}.${key}" >&2
    return 1
  }
  printf '%s\n' "$value"
}

load_stack_outputs() {
  [[ -r "$OUTPUTS_FILE" ]] || {
    echo "Outputs file not found: ${OUTPUTS_FILE}" >&2
    return 1
  }
  local dist_url dist_id frontend_bucket cognito_domain cognito_client_id cognito_user_pool_id
  dist_url=$(require_output DistributionUrl) || return 1
  dist_id=$(require_output DistributionId) || return 1
  frontend_bucket=$(require_output FrontendBucketName) || return 1
  cognito_domain=$(require_output CognitoDomainUrl) || return 1
  cognito_client_id=$(require_output CognitoClientId) || return 1
  cognito_user_pool_id=$(require_output CognitoUserPoolId) || return 1

  [[ "$dist_url" =~ ^https://[^[:space:]]+$ ]] || {
    echo "DistributionUrl must start with https://: ${dist_url}" >&2
    return 1
  }
  [[ "$cognito_domain" =~ ^https://[^[:space:]]+$ ]] || {
    echo "CognitoDomainUrl must start with https://: ${cognito_domain}" >&2
    return 1
  }

  export DIST_URL="$dist_url"
  export DIST_ID="$dist_id"
  export FRONTEND_BUCKET="$frontend_bucket"
  export COGNITO_DOMAIN="$cognito_domain"
  export COGNITO_CLIENT_ID="$cognito_client_id"
  export COGNITO_USER_POOL_ID="$cognito_user_pool_id"
}

load_stack_outputs
```

### Register Cognito in Google Cloud Console

Sign-in follows a two-hop OAuth flow: browser -> Cognito Hosted UI (`${COGNITO_DOMAIN}`) -> Google -> `${COGNITO_DOMAIN}/oauth2/idpresponse` -> `${DIST_URL}/auth/callback`.

In Google Cloud Console (**APIs & Services -> Credentials -> your OAuth 2.0 Web client**), add:

- **Authorized JavaScript origin:** `${COGNITO_DOMAIN}`
- **Authorized redirect URI:** `${COGNITO_DOMAIN}/oauth2/idpresponse`

Confirm in **APIs & Services -> OAuth consent screen** that the app is published or that every tester Google account is listed under **Test users**.

## 4. Build, Archive, and Publish the Frontend

### Same-Origin PKCE and Non-Destructive Rollout Rules

- Set `REACT_APP_API_URL=""` so API calls stay same-origin through CloudFront `/api/*`.
- Explicitly set `REACT_APP_COGNITO_REDIRECT_URI=""` to block any inherited shell or `.env` value. With `REACT_APP_COGNITO_REDIRECT_URI` empty, `src/services/auth/auth.ts` uses `${window.location.origin}/auth/callback`. During sign-in, the SPA writes `vs_auth_pkce` (`codeVerifier` and `state`) to `window.sessionStorage` on the active origin and exchanges the authorization code at `${COGNITO_DOMAIN}/oauth2/token` upon return to `/auth/callback`. Keeping the redirect URI same-origin avoids `Invalid or expired OAuth state parameter` failures.
- `npm run build` uses Vite with source maps disabled and runs `scripts/check-production-artifacts.cjs`, failing if source maps or legacy Firebase/RxFire references appear in `build/`.
- `FrontendBucket` does not enable S3 versioning. Save a durable compressed archive under `$RELEASE_ARCHIVE_DIR` (and mirror it to long-term release storage if needed) before uploading.
- Never use `--delete` during a rollout. Keep prior immutable hashed assets under `static/` so active viewers and rollbacks never hit missing JS/CSS chunks, and upload `index.html` last.

Define a reusable `publish_frontend_dir` helper (also used for frontend rollbacks in Section 6):

```bash
publish_frontend_dir() {
  local source_dir="$1"
  (
    set -euo pipefail
    [[ -f "${source_dir}/index.html" && -d "${source_dir}/static" ]] || {
      echo "Build directory must contain index.html and static/: ${source_dir}" >&2
      exit 1
    }
    verify_aws_target || exit 1
    load_stack_outputs || exit 1

    # 1. Immutable hashed assets (keep prior versions; no --delete)
    aws s3 sync "${source_dir}/static" "s3://${FRONTEND_BUCKET}/static" \
      --region "$REGION" \
      --cache-control "public, max-age=31536000, immutable" || exit 1

    # 2. Root files except index.html (no --delete)
    aws s3 sync "$source_dir" "s3://${FRONTEND_BUCKET}" \
      --region "$REGION" \
      --exclude "static/*" \
      --exclude "index.html" \
      --cache-control "no-cache" || exit 1

    # 3. Publish index.html last so viewers never load references to unuploaded assets
    aws s3 cp "${source_dir}/index.html" "s3://${FRONTEND_BUCKET}/index.html" \
      --region "$REGION" \
      --cache-control "no-cache" \
      --content-type "text/html; charset=utf-8" || exit 1

    # 4. Invalidate non-hashed entrypoints (add "/service-worker.js" only if upgrading from a legacy build that shipped one)
    aws cloudfront create-invalidation \
      --distribution-id "$DIST_ID" \
      --paths "/index.html" "/manifest.json" "/"
  )
}
```

Run build, durable archive creation, and upload in one fail-closed pipeline so any output, build, or archive failure aborts before touching S3 or CloudFront:

```bash
(
  set -euo pipefail
  umask 077
  verify_aws_target
  load_stack_outputs

  release_sha=$(git rev-parse --short HEAD)
  release_stamp=$(date -u +%Y%m%dT%H%M%SZ)
  release_archive="${RELEASE_ARCHIVE_DIR}/${release_stamp}-${release_sha}.tar.gz"
  archive_tmp=$(mktemp "${RELEASE_ARCHIVE_DIR}/.tmp.XXXXXX")
  trap 'rm -f -- "$archive_tmp"' EXIT

  REACT_APP_API_URL="" \
  REACT_APP_AUTH_MODE=cognito \
  REACT_APP_COGNITO_DOMAIN="$COGNITO_DOMAIN" \
  REACT_APP_COGNITO_CLIENT_ID="$COGNITO_CLIENT_ID" \
  REACT_APP_COGNITO_REDIRECT_URI="" \
  npm run build

  tar -czf "$archive_tmp" -C build .
  mv "$archive_tmp" "$release_archive"
  echo "Archived frontend release: ${release_archive}"

  publish_frontend_dir build
)
```

## 5. Post-Deploy Verification

### Security Headers and SPA Deep Links

Confirm extensionless routes return `200` (`index.html`) with all four CloudFront security headers:

```bash
curl -sSI "${DIST_URL}/images" \
  | grep -iE '^(http/|strict-transport-security|x-content-type-options|x-frame-options|referrer-policy)'
```

Expected headers:

- `Strict-Transport-Security: max-age=63072000; includeSubDomains`
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: strict-origin-when-cross-origin`

### Unauthenticated API Checks

Both endpoints must return `401` JSON with `Cache-Control: no-store`:

```bash
curl -sSi "${DIST_URL}/api/me"
curl -sSi "${DIST_URL}/api/image-generation"
```

### Author Checks (Sign-In, Profile, Generation availability, Uploads, Publish)

1. Open `${DIST_URL}` in a browser and sign in with Google. Confirm Cognito redirects to `${DIST_URL}/auth/callback`, completes PKCE without OAuth state errors, and returns to `/`.
2. Copy the Cognito ID token from an authenticated `/api/*` request header in DevTools, read it silently without recording it in history, and pass it to `curl` via stdin (`-K -`) so it stays out of process arguments:

```bash
IFS= read -rs -p "Cognito ID token: " ID_TOKEN
printf '\n'

printf 'header = "Authorization: Bearer %s"\n' "$ID_TOKEN" \
  | curl -sSi -K - "${DIST_URL}/api/me"

printf 'header = "Authorization: Bearer %s"\n' "$ID_TOKEN" \
  | curl -sSi -K - "${DIST_URL}/api/image-generation"

unset ID_TOKEN
```

Expect:

- `/api/me`: `200` JSON with `Cache-Control: no-store` and only the five sanitized profile fields (`uid`, `displayName`, `email`, `phoneNumber`, `photoURL`).
- `/api/image-generation`: `200` JSON with `Cache-Control: no-store` and no credential fields.

3. In the browser as the signed-in author:
   - Upload an image at `/images/upload` and an audio track on Canvas. Confirm direct S3 `PUT`, `POST /api/media/complete`, thumbnail rendering, and audio playback/seeking (`206 Partial Content`) succeed.
   - Save and publish **Story A** (`isPublic: true`) referencing both the uploaded image (`IMAGE_ID`) and audio track (`AUDIO_ID`).

### Anonymous Viewer Checks

1. Open `${DIST_URL}/canvas/${STORY_A_ID}` in a private/incognito window. Confirm the story renders, the image loads, and the audio plays and seeks without signing in.
2. Navigate directly to `${DIST_URL}/api/public/stories/${STORY_A_ID}` in a browser tab and confirm JSON is returned (never cached `200` HTML from a service worker).
3. Verify the anonymous API endpoints without credentials, capture one presigned S3 `GET` URL into a private `0600` `curl` config file (keeping the signed URL out of terminal output and command arguments), and prove an actual `GET` returns `200` before unpublishing:

```bash
STORY_A_ID="<STORY_A_ID>"
IMAGE_ID="<IMAGE_ID>"
AUDIO_ID="<AUDIO_ID>"
SIGNED_URL_CFG="${DEPLOY_STATE_DIR}/signed-get.curl"

(
  set -euo pipefail
  umask 077
  verify_aws_target
  load_stack_outputs

  curl -sSi "${DIST_URL}/api/public/stories/${STORY_A_ID}"

  headers_file=$(mktemp "${DEPLOY_STATE_DIR}/headers.XXXXXX")
  trap 'rm -f -- "$headers_file"' EXIT

  audio_status=$(curl -sS -o /dev/null -D "$headers_file" -w '%{http_code}' \
    "${DIST_URL}/api/public/stories/${STORY_A_ID}/media/audio/${AUDIO_ID}")
  [[ "$audio_status" == "302" ]] || { echo "Expected 302 for audio, got ${audio_status}" >&2; exit 1; }
  grep -iE '^(http/|cache-control:|referrer-policy:)' "$headers_file"

  image_status=$(curl -sS -o /dev/null -D "$headers_file" -w '%{http_code}' \
    "${DIST_URL}/api/public/stories/${STORY_A_ID}/media/image/${IMAGE_ID}")
  [[ "$image_status" == "302" ]] || { echo "Expected 302 for image, got ${image_status}" >&2; exit 1; }
  grep -iE '^(http/|cache-control:|referrer-policy:)' "$headers_file"

  awk 'tolower($1) == "location:" { sub(/\r$/, "", $2); print $2; exit }' "$headers_file" \
    | jq -Rr 'select(startswith("https://")) | "url = " + tojson' > "$SIGNED_URL_CFG"
  [[ -s "$SIGNED_URL_CFG" ]] || { echo "Missing https:// Location header" >&2; exit 1; }

  # Actual GET (not HEAD/curl -I, which fails S3 GET signatures even before expiry)
  pre_status=$(curl -sS -o /dev/null -w '%{http_code}' -K "$SIGNED_URL_CFG")
  echo "Signed GET status before unpublish: ${pre_status}"
  [[ "$pre_status" == "200" ]] || { echo "Expected 200 before unpublish, got ${pre_status}" >&2; exit 1; }
)
```

Expect `200` JSON for the story, `302 Found` with `Cache-Control: no-store, private` and `Referrer-Policy: no-referrer` for both media redirects, and `200` for the signed `GET` before unpublishing.

### Unpublish Revocation and Signed-GET Lifetime

1. Unpublish Story A (`PATCH /api/stories/${STORY_A_ID}` with `{"isPublic": false}` or toggle **Public** off in the UI).
2. Re-check all three anonymous endpoints immediately without credentials:

```bash
curl -sSi "${DIST_URL}/api/public/stories/${STORY_A_ID}"
curl -sSi "${DIST_URL}/api/public/stories/${STORY_A_ID}/media/image/${IMAGE_ID}"
curl -sSi "${DIST_URL}/api/public/stories/${STORY_A_ID}/media/audio/${AUDIO_ID}"
```

Expect `404` JSON with `Cache-Control: no-store` on every call (never `200` HTML). If another published **Story B** references the same `IMAGE_ID` or `AUDIO_ID`, confirm `/api/public/stories/${STORY_B_ID}/media/...` still returns `302`.

3. **Actual brief lifetime of signed GETs after unpublish:**
   - New anonymous calls to `/api/public/stories/:id` and `/api/public/stories/:id/media/:kind/:id` return `404` once DynamoDB reflects `isPublic: false` (`DynamoStoryStore.getById` uses eventually consistent reads, so a sub-second propagation window is possible).
   - Any presigned S3 `GET` URL already issued via a `302` redirect before unpublish remains valid directly against S3 until its signature expires — up to `PUBLIC_MEDIA_REDIRECT_TTL_SECONDS` (**60 seconds** in `infra/lib/video-storyteller-stack.ts`). (Owner-only signed URLs use `MEDIA_URL_TTL_SECONDS=300`, i.e., 5 minutes.)
   - Wait more than 60 seconds after capturing `$SIGNED_URL_CFG`, then confirm an actual `GET` returns `403` and remove the config file:

```bash
(
  set -euo pipefail
  trap 'rm -f -- "$SIGNED_URL_CFG"' EXIT
  [[ -r "$SIGNED_URL_CFG" ]] || { echo "Missing ${SIGNED_URL_CFG}" >&2; exit 1; }
  post_status=$(curl -sS -o /dev/null -w '%{http_code}' -K "$SIGNED_URL_CFG")
  echo "Signed GET status after >60s TTL: ${post_status}"
  [[ "$post_status" == "403" ]] || { echo "Expected 403 after TTL expiry, got ${post_status}" >&2; exit 1; }
)
```

## 6. Rollback Procedure and Limitations

### Frontend Rollback

Restore a durable release archive from `$RELEASE_ARCHIVE_DIR` (or check out `<GOOD_SHA>` in a clean directory and rebuild using the Section 4 build pipeline with the same `COGNITO_DOMAIN`, `COGNITO_CLIENT_ID`, `REACT_APP_API_URL=""`, and `REACT_APP_COGNITO_REDIRECT_URI=""`) and republish via `publish_frontend_dir`:

```bash
ROLLBACK_ARCHIVE="${RELEASE_ARCHIVE_DIR}/<TIMESTAMP>-<GOOD_SHA>.tar.gz"

(
  set -euo pipefail
  umask 077
  verify_aws_target
  [[ -r "$ROLLBACK_ARCHIVE" ]] || { echo "Rollback archive not found: ${ROLLBACK_ARCHIVE}" >&2; exit 1; }

  rollback_dir=$(mktemp -d "${DEPLOY_STATE_DIR}/rollback.XXXXXX")
  trap 'rm -rf -- "$rollback_dir"' EXIT

  tar -xzf "$ROLLBACK_ARCHIVE" -C "$rollback_dir"
  publish_frontend_dir "$rollback_dir"
)
```

### API and Infrastructure Rollback

**Never run `cdk destroy VideoStoryteller-prod` as a rollback.** In `prod`, `FrontendBucket`, `MediaBucket`, `AppTable`, `UserPool`, and `ApiFunctionLogGroup` set `RemovalPolicy.RETAIN`, while `UserPoolDomain`, `SpaPublicClient`, and `GoogleIdentityProvider` default to `Delete`. Replacing `UserPool` breaks all user `sub` ownership keys across DynamoDB and S3.

Because `HttpApi` integrates directly with Lambda `$LATEST` (no Lambda versions or aliases), roll back backend or stack changes by checking out `<GOOD_SHA>` in a clean checkout or worktree, keeping the exact same `STAGE`, `ACCOUNT_ID`, `REGION`, secret ARNs, and any `COGNITO_DOMAIN_PREFIX` override, rebuilding, and calling `deploy_stack`:

```bash
(
  set -euo pipefail
  verify_aws_target
  # Run inside a clean checkout or worktree at <GOOD_SHA>
  npm --prefix backend ci
  npm --prefix infra ci
  npm --prefix infra run build
  deploy_stack
)
```

**Google OAuth credential recovery:** If Google OAuth credentials were rotated or corrupted, update the secret value in Secrets Manager (using a `0600` file, not inline CLI arguments) **and** update the Cognito Identity Provider via `aws cognito-idp update-identity-provider --region "$REGION" --user-pool-id "$COGNITO_USER_POOL_ID" --provider-name Google --provider-details "file://${details_file}"` (or trigger a CloudFormation update on `GoogleIdentityProvider`), because CloudFormation dynamic secret references do not refresh automatically on secret edits.

### Rollback Limitations

- **First deployment:** There is no prior deployed frontend build or Lambda revision to roll back to. If the first deployment fails smoke checks, fix forward and redeploy (or temporarily publish a static maintenance `index.html` while fixing). Do not destroy `prod` after any user has signed in.
- **Persistent data (DynamoDB and S3):**
  - Rolling back code or CDK does **not** undo writes or deletions in `AppTable` or `MediaBucket`.
  - `AppTable` enables Point-in-Time Recovery (PITR) in `prod`: restore to a new table at the target timestamp and reconcile affected `STORY#` / `MEDIA#` records manually.
  - Neither `MediaBucket` nor `FrontendBucket` enables S3 versioning: deleted media objects (`DELETE /api/media/:kind/:id`) cannot be recovered from S3, and overwritten frontend files require your durable release archive in `$RELEASE_ARCHIVE_DIR`.
  - `UserPool` `sub` claims are the ownership keys (`authorId`, `media/<uid>/...`); never replace the `UserPool`.
- **Non-prod (`dev`) teardown:** `dev` uses `RemovalPolicy.DESTROY` without `autoDeleteObjects`, so `cdk destroy VideoStoryteller-dev` fails unless `FrontendBucket` and `MediaBucket` are emptied first.

## 7. Offline Verification (Zero AWS Credentials)

Run local static checks, tests, and offline CloudFormation synthesis with no AWS credentials:

```bash
npm --prefix backend run typecheck
npm --prefix backend test
npm --prefix infra run typecheck
npm --prefix infra run build
npm --prefix infra test
npm --prefix infra run synth -- -c stage=dev
npm --prefix infra run synth -- -c stage=prod
```
