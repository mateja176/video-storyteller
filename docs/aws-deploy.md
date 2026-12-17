# AWS Deployment Runbook

This runbook deploys the `video-storyteller` serverless AWS stack (`infra/`) and the production frontend bundle behind CloudFront.

## 1. Prerequisites

- Node.js 24+ and npm 11+.
- AWS CLI v2 authenticated against the target AWS account and region (`aws sts get-caller-identity` succeeds).
- A Google Cloud OAuth 2.0 Web Application client (for Cognito Hosted UI sign-in).
- IconFinder API v3 OAuth client credentials (for `/api/iconfinder/search`).
- The backend package (`backend/`) present so CDK bundles `backend/src/lambda.ts` with `esbuild`.

Run the commands from the repository root. Install the frontend and Lambda dependencies, then compile the CDK application.

```bash
npm ci --ignore-scripts
npm --prefix backend ci
npm --prefix infra ci
npm --prefix infra run build
```

Set `ACCOUNT_ID` and `REGION` for the target environment. Bootstrap CDK once per AWS account and region:

```bash
(cd infra && npx cdk bootstrap "aws://${ACCOUNT_ID}/${REGION}")
```

## 2. Create Secrets in AWS Secrets Manager

Never commit OAuth or API secrets to Git or pass them in plaintext to CDK. Create both secrets in Secrets Manager in the target region before deploying.

### Google OAuth Secret

```bash
GOOGLE_SECRET_ARN=$(aws secretsmanager create-secret \
  --name video-storyteller/prod/google-oauth \
  --description "Google OAuth credentials for Cognito Hosted UI" \
  --secret-string '{"clientId":"<GOOGLE_CLIENT_ID>","clientSecret":"<GOOGLE_CLIENT_SECRET>"}' \
  --query ARN --output text)
```

### IconFinder Secret

```bash
ICONFINDER_SECRET_ARN=$(aws secretsmanager create-secret \
  --name video-storyteller/prod/iconfinder \
  --description "IconFinder API v3 credentials for Lambda proxy" \
  --secret-string '{"clientId":"<ICONFINDER_CLIENT_ID>","clientSecret":"<ICONFINDER_CLIENT_SECRET>"}' \
  --query ARN --output text)
```

If you deploy without passing secret ARNs, CDK creates placeholder Secrets Manager resources. Populate those generated secrets with `aws secretsmanager put-secret-value` before testing Google login or IconFinder search.

## 3. Deploy the Infrastructure Stack

Deploy `prod` (or `dev`) and write stack outputs to a local file:

```bash
(cd infra && npx cdk deploy VideoStoryteller-prod \
  -c stage=prod \
  -c googleOAuthSecretArn="$GOOGLE_SECRET_ARN" \
  -c iconfinderSecretArn="$ICONFINDER_SECRET_ARN" \
  --outputs-file /tmp/vs-outputs.json)
```

Optional CDK context flags:

- `-c customDomainName=stories.example.com` — adds `https://stories.example.com` to `ALLOWED_ORIGINS`, `PUBLIC_API_ORIGIN`, Media S3 CORS, and Cognito callback/logout URLs. Wire the CloudFront alias, ACM certificate (`us-east-1`), and Route 53 record when using a custom domain.
- `-c extraCorsOrigins=https://preview.example.com` — comma-separated list of additional allowed origins.

Export the stack outputs into shell variables:

```bash
STACK=VideoStoryteller-prod
DIST_URL=$(jq -r ".\"$STACK\".DistributionUrl" /tmp/vs-outputs.json)
DIST_ID=$(jq -r ".\"$STACK\".DistributionId" /tmp/vs-outputs.json)
FRONTEND_BUCKET=$(jq -r ".\"$STACK\".FrontendBucketName" /tmp/vs-outputs.json)
COGNITO_DOMAIN=$(jq -r ".\"$STACK\".CognitoDomainUrl" /tmp/vs-outputs.json)
COGNITO_CLIENT_ID=$(jq -r ".\"$STACK\".CognitoClientId" /tmp/vs-outputs.json)
```

### Configure Google Cloud Authorized Redirect URI

In Google Cloud Console (APIs & Services -> Credentials -> your OAuth 2.0 Web client), add:

- Authorized JavaScript origin: `${COGNITO_DOMAIN}`
- Authorized redirect URI: `${COGNITO_DOMAIN}/oauth2/idpresponse`

## 4. Build and Sync the Frontend

Build the production SPA using the Cognito outputs from the stack. Leave `REACT_APP_API_URL` empty so API calls stay same-origin through CloudFront `/api/*`.

```bash
GENERATE_SOURCEMAP=false \
REACT_APP_API_URL="" \
REACT_APP_AUTH_MODE=cognito \
REACT_APP_COGNITO_DOMAIN="$COGNITO_DOMAIN" \
REACT_APP_COGNITO_CLIENT_ID="$COGNITO_CLIENT_ID" \
REACT_APP_COGNITO_REDIRECT_URI="${DIST_URL}/auth/callback" \
npm run build
```

Upload hashed assets under `build/static/` with long-lived immutable caching first, then sync the remaining root files (including `index.html`, `asset-manifest.json`, and `manifest.json`) with `no-cache`:

```bash
aws s3 sync build/static "s3://${FRONTEND_BUCKET}/static" \
  --delete \
  --cache-control "public, max-age=31536000, immutable"

aws s3 sync build "s3://${FRONTEND_BUCKET}" \
  --delete \
  --exclude "static/*" \
  --cache-control "no-cache"
```

Invalidate CloudFront so viewers receive the new `index.html` and manifest immediately:

```bash
aws cloudfront create-invalidation \
  --distribution-id "$DIST_ID" \
  --paths "/index.html" "/asset-manifest.json" "/manifest.json" "/"
```

## 5. Post-Deploy Verification

### Security Headers and SPA Routing

Confirm deep links return `200` (`index.html`) with the CloudFront security headers policy:

```bash
curl -sSI "${DIST_URL}/images" | grep -iE '^(http/|strict-transport-security|x-content-type-options|x-frame-options|referrer-policy)'
```

Expected headers:

- `Strict-Transport-Security: max-age=63072000; includeSubDomains`
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: strict-origin-when-cross-origin`

### Verify `/api/me`

1. Unauthenticated call returns `401` with `Cache-Control: no-store`:

```bash
curl -sSi "${DIST_URL}/api/me"
```

2. Sign in through the browser at `${DIST_URL}` via Google, capture the Cognito ID token from an authenticated API request in DevTools (`ID_TOKEN`), and verify `/api/me` returns `200` with only the 5 user profile fields (`uid`, `displayName`, `email`, `phoneNumber`, `photoURL`):

```bash
curl -sSi -H "Authorization: Bearer ${ID_TOKEN}" "${DIST_URL}/api/me"
```

### Verify `/api/iconfinder/search`

1. Unauthenticated call returns `401`:

```bash
curl -sSi "${DIST_URL}/api/iconfinder/search?query=camera"
```

2. Authenticated call returns `200` JSON with `Cache-Control: no-store` and no credential fields:

```bash
curl -sSi -H "Authorization: Bearer ${ID_TOKEN}" "${DIST_URL}/api/iconfinder/search?query=camera&count=5"
```

### Verify Unpublish Revocation

1. Create and publish Story A (`STORY_A_ID`) with an uploaded image (`IMAGE_ID`) and audio track (`AUDIO_ID`).
2. Confirm anonymous access works while published:

```bash
curl -sSi "${DIST_URL}/api/public/stories/${STORY_A_ID}"
curl -sSI "${DIST_URL}/api/public/stories/${STORY_A_ID}/media/image/${IMAGE_ID}"
```

Expect `200` for the story JSON and `302 Found` with `Cache-Control: no-store, private` for the media redirect.

3. Unpublish Story A (`PATCH /api/stories/${STORY_A_ID}` with `{"isPublic": false}` or toggle the Public switch in the UI).
4. Immediately re-check both endpoints without credentials:

```bash
curl -sSi "${DIST_URL}/api/public/stories/${STORY_A_ID}"
curl -sSi "${DIST_URL}/api/public/stories/${STORY_A_ID}/media/image/${IMAGE_ID}"
curl -sSi "${DIST_URL}/api/public/stories/${STORY_A_ID}/media/audio/${AUDIO_ID}"
```

Every call must return HTTP `404` JSON with `Cache-Control: no-store` (never `200` HTML from `index.html`). If another published Story B references the same `IMAGE_ID` or `AUDIO_ID`, confirm `/api/public/stories/${STORY_B_ID}/media/...` still returns `302` and `200`/`206`.

## 6. Offline Verification (Zero AWS Credentials)

Run all static checks, security/IAM template assertions, and offline CloudFormation synthesis locally:

```bash
npm --prefix infra run typecheck
npm --prefix infra run build
npm --prefix infra test
npm --prefix infra run synth -- -c stage=dev
npm --prefix infra run synth -- -c stage=prod
```
