# Video Storyteller

Video Storyteller lets authors arrange text and images on a canvas, add audio,
and play back timed edits. Authors can save drafts in Firestore and share
published stories by URL.

## Run the checks locally

Use the Node version in `.nvmrc` and Java 17 for the Firestore emulator.
The following commands run without a Firebase account.

```sh
nvm install
nvm use
npm ci --ignore-scripts
npm run typecheck
CI=true npm test -- --runInBand
npm run test:firestore
npm run lint
npm run build
```

The install skips package lifecycle scripts, including the Cypress binary
download and Git hook installation. Run `npx cypress install` separately if
you need the browser smoke test.

Jest loads the placeholder configuration in `.env.test`. The Firestore test
starts the emulator on localhost port 8080 with the repository's rules and
the demo project `demo-video-storyteller`. Leave ports 8080 and 4400 free.
The Firebase CLI downloads the emulator on the first run and stops it after
the test. The test saves a draft and verifies that a second user can read
the published story.

The start and build scripts enable the legacy OpenSSL provider for webpack 4.
Remove the flag when upgrading the build tooling. A successful build checks
compilation only. The browser needs the configuration below.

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
configured Firebase project. Only the Firestore integration test connects
to the local emulator. The image search service has a separate endpoint
in [`src/models/iconFinder.ts`](src/models/iconFinder.ts).

For a deployable build, supply the same variables through the build
environment or `.env.production.local` before running `npm run build`.

## Contributing

Use [Conventional Commits](https://www.conventionalcommits.org/) and follow
the [contributing guide](CONTRIBUTING.md).
