# Editor browser test

Run from the repository root with the pinned Node version, Java 17,
Chromium, and Playwright CLI 0.1.13 on `PATH`. Install the repository's
dependencies with `npm ci --ignore-scripts --prefer-offline` first. Install
the CLI separately with `npm install --global @playwright/cli@0.1.13` if needed.

Run the repository's `npm run test:firestore` once to cache its Firestore
emulator JAR. The browser test starts a fresh emulator with the repository's
rules on loopback port 8211 and starts the app on loopback port 3211.

```sh
npm run test:browser
```

Set `CHROMIUM` if the executable differs from `/snap/bin/chromium`,
or `PLAYWRIGHT_CLI` if the CLI has a different path. The runner respects
`FIREBASE_EMULATORS_PATH` for the JAR cache and `BROWSER_ARTIFACTS` for
screenshots, which default to `coverage/browser`.

The test supplies a synthetic Firebase Auth session and exercises the
application's Firestore code against the emulator. It blocks external browser
requests. It checks story creation, text drag and edit, saving and reopening
after reload, playback of the saved text edit, switching between stories, and
the selected story's rename and copied public URL. Google sign-in, remote
Firebase services, and third-party share sites are outside its scope.
