# Video Storyteller

Video Storyteller lets authors arrange text and images on a canvas, add audio,
and play back timed edits. Authors can save drafts in Firestore and share
published stories by URL.

## Run the checks locally

Use the Node version in `.nvmrc` and Java 17 for the Firestore and Storage
emulators.
Install [Playwright CLI and Chromium](scripts/browser/README.md) for the editor test.
The following commands run without a Firebase account.

```sh
nvm install
nvm use
npm ci --ignore-scripts
npm --prefix tools/storage-emulator ci --ignore-scripts
npm run typecheck
CI=true npm test -- --runInBand
npm run lint
npm run test:firestore
npm run test:storage
npm run test:browser
CI=true npm run build
```

The install skips package lifecycle scripts, including the Cypress binary
download and Git hook installation. The editor test uses Playwright. It
creates and edits a story, reloads the saved draft, plays the timeline,
and checks publication and clipboard links after switching stories.
The Storage test uses a separately pinned Firebase CLI in
`tools/storage-emulator`, because the repository's legacy CLI lacks the
Storage emulator. It requires the owner and anonymous access checks to pass.

The [verification workflow](.github/workflows/verify.yml) runs on pull
requests and pushes to `stabilize/**`. It uses placeholder settings for the
build and has no deployment step. The separate staging workflow deploys
Hosting on pushes to `develop` after it verifies the staging image search
endpoint. Production builds disable source maps and fail if the output contains
a source map file or a source map reference.

Jest loads the placeholder configuration in `.env.test`. The Firestore test
starts the emulator on localhost port 8080 with the repository's rules and
the demo project `demo-video-storyteller`. Leave ports 8080, 9199 and 4400
free. The Firebase CLI downloads the emulator on the first run and stops it
after the test. The test saves a draft and verifies that a second user can
read the published story.

The development server and production build use Node's default OpenSSL
configuration. The npm overrides select webpack 4.47.0 and babel-loader
8.2.3 for Create React App (CRA), which pins webpack 4.42.0 and babel-loader
8.1.0. The existing `SKIP_PREFLIGHT_CHECK=true` setting in `.env` skips CRA's
dependency version check. TypeScript and ESLint checks still run.

## Run the editor

Copy `.env.test` to `.env.development.local` and replace the placeholders
with your development project's public web configuration. Keep local
overrides out of Git. All 13 variables are required by
[`src/services/env.ts`](src/services/env.ts).

- Set the eight `REACT_APP_FIREBASE_CONFIG_*` values from the Firebase web app.
  Enable Google sign-in, Firestore and Storage in that development project.
- Set `REACT_APP_STRIPE_PUB`, `REACT_APP_DISQUS_SHORTNAME`,
  `REACT_APP_LOG_ROCKET_ID`, `REACT_APP_GOOGLE_API_KEY` and
  `REACT_APP_MIXPANEL_TOKEN` for the corresponding integrations.

Run `npm start` and open <http://localhost:3000>. The editor uses the
configured Firebase project. The Firestore and browser tests use a local
emulator. The browser test also supplies a synthetic sign-in session.
The image search service has a separate endpoint
in [`src/models/iconFinder.ts`](src/models/iconFinder.ts).

For a deployable build, supply the same variables through the build
environment or `.env.production.local` before running `npm run build`.

## Configure staging releases

Set the Actions repository variable `REACT_APP_ICONFINDER_SEARCH_URL` to the
deployed `iconfinderSearch` HTTPS trigger for `video-storyteller-dev`. Copy the
regional `cloudfunctions.net` trigger URL from the staging function. The
workflow checks that the URL belongs to the staging project and accepts staging
CORS preflight. It also checks that the endpoint returns HTTP 401 for an
anonymous search. The build and Hosting deployment stop if these checks fail.
The browser uses this public URL. Keep IconFinder credentials in the function's
secret configuration.

## Contributing

Use [Conventional Commits](https://www.conventionalcommits.org/) and follow
the [contributing guide](CONTRIBUTING.md).
