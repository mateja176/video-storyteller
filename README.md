# Video Storyteller

Video Storyteller lets authors arrange text and images on a canvas, attach audio
tracks, and play back timed story edits. Authors save drafts to DynamoDB and
S3 through a serverless AWS API and share published stories by URL.

## Architecture

The repository runs on an all-AWS stack with local Node 24 adapters for offline
development and testing:

- **Frontend (`src/`):** React + Redux SPA served from a private S3 bucket
  behind CloudFront with Origin Access Control (OAC) and a CloudFront Function
  for SPA deep-link routing.
- **Backend API (`backend/`):** Hono HTTP API on Node 24 (`ARM64` AWS Lambda
  behind API Gateway HTTP API v2 at `/api/*`). Uses DynamoDB single-table
  storage for stories and media metadata, private S3 media storage with
  presigned uploads/downloads, and an optional queue for image generation. The image worker reads its OpenAI key from Secrets Manager.
- **Auth:** Amazon Cognito User Pool Hosted UI with Google IdP and OAuth 2.0
  Authorization Code Grant + PKCE (`S256`). Local development and browser tests
  use `AUTH_MODE=local` (`backend/src/localServer.ts`), which fails closed if
  `NODE_ENV=production`.
- **Media revocation and range seeking:** Stories store stable `media://`
  references instead of expiring URLs. Public viewers load media through
  story-scoped `/api/public/stories/:storyId/media/:kind/:id` redirects
  (`Cache-Control: no-store`), so unpublishing a story immediately revokes
  public access while preserving HTTP `206 Partial Content` audio seeking.
- **Infrastructure (`infra/`):** AWS CDK v2 stack with least-privilege IAM and
  offline CloudFormation synthesis and security assertions.

## Run checks locally

Use the Node 24 version in `.nvmrc`. All checks run locally without Java,
Docker, or AWS credentials.

```sh
nvm install
nvm use

# Backend API contract and security tests
npm --prefix backend ci
npm --prefix backend run typecheck
npm --prefix backend run build
npm --prefix backend test

# AWS CDK infrastructure assertions and offline synthesis
npm --prefix infra ci
npm --prefix infra run typecheck
npm --prefix infra run build
npm --prefix infra test
npm --prefix infra run synth

# Frontend unit tests, lint, typecheck, and production build
npm ci --ignore-scripts
npm run typecheck
npm run lint
CI=true npm test -- --runInBand
CI=true npm run build

# Full-stack Playwright Chromium E2E suite against the local Hono backend
npm run test:browser
```

The root install skips lifecycle scripts (including local Git hooks). See
[scripts/browser/README.md](scripts/browser/README.md) for Playwright CLI and
Chromium setup.

The [verification workflow](.github/workflows/verify.yml) runs `backend`,
`infra`, `frontend`, and `browser` jobs on every push and pull request.
Production builds disable source maps and fail if any `.map` file, source map
reference, or legacy Firebase/RxFire reference appears in `build/`.

## Run locally for development

Start the local Hono backend with ephemeral storage and local JWT auth. Set `LOCAL_IMAGE_GENERATION_FIXTURE=true` to test the image editor with a fixed PNG. Image generation is off by default. The fixture takes precedence over Codex so browser tests never use your account.

```sh
HOST=127.0.0.1 PORT=4000 AUTH_MODE=local ALLOWED_ORIGINS=http://localhost:3000,http://127.0.0.1:3000 npm --prefix backend run start:local
```

In a second terminal, start the Vite development server with the local backend.
Save your work before editing reducers because Vite reloads the page when they change.

```sh
REACT_APP_API_URL=http://127.0.0.1:4000 REACT_APP_AUTH_MODE=local npm start
```

Open <http://localhost:3000> and click **Sign in** to create a local session.

### Optional local Codex images

Use this only on a trusted development machine. Check `codex login status` for your ChatGPT login. Start the backend with the following command and use the same Vite command as above.

```sh
LOCAL_IMAGE_GENERATION=codex HOST=127.0.0.1 PORT=4000 AUTH_MODE=local npm --prefix backend run start:local
```

Open **Images**, describe the image and choose **Generate image**. Choose **Refine** under a PNG, JPEG or WebP to make a variation. The CLI sends the prompt and optional reference to OpenAI. This uses your Codex allowance. It does not require an Images API key.

The server accepts one Codex job at a time. Each job runs in a temporary directory with a four-minute timeout. The CLI must support `codex exec --json` and save the PNG under `$CODEX_HOME/generated_images/<thread-id>/` (tested with 0.175.0). Codex retains its output there after the local media library shuts down. The server removes its temporary reference copy.

Keep the server on loopback. Local sign-in is for testing and anyone who can reach it could consume your allowance. Do not expose it through a tunnel or proxy.

### Production configuration

Production builds require `REACT_APP_AUTH_MODE=cognito` (the default) and leave
`REACT_APP_API_URL` empty so `/api/*` stays same-origin behind CloudFront:

- `REACT_APP_COGNITO_DOMAIN`: Cognito Hosted UI origin.
- `REACT_APP_COGNITO_CLIENT_ID`: Cognito public SPA client ID (PKCE, no secret).
- `REACT_APP_COGNITO_REDIRECT_URI`: Optional; defaults to
  `${window.location.origin}/auth/callback`.
- Optional telemetry/integration keys (`REACT_APP_LOG_ROCKET_ID`,
  `REACT_APP_MIXPANEL_TOKEN`, `REACT_APP_DRIFT_ID`, `REACT_APP_GOOGLE_API_KEY`) are non-fatal when
  unset.

## Deploy to AWS

Follow the end-to-end deployment and post-deploy verification runbook in
[docs/aws-deploy.md](docs/aws-deploy.md).

## Contributing

Use [Conventional Commits](https://www.conventionalcommits.org/) and follow the
[contributing guide](CONTRIBUTING.md).
