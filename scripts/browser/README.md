# Full-Stack Browser E2E Suite

Run from the repository root with Node 24 (`.nvmrc`), Chromium, and Playwright CLI
`0.1.13` on `PATH`. Install root and backend dependencies first:

```sh
npm ci --ignore-scripts
npm --prefix backend ci
```

Install Playwright CLI globally if it is not already on `PATH`:

```sh
npm install --global @playwright/cli@0.1.13
```

Run the suite without Java, Docker, Firebase emulators, or AWS credentials:

```sh
npm run test:browser
```

Set `CHROMIUM` if the browser executable differs from `/snap/bin/chromium`,
`PLAYWRIGHT_CLI` if the CLI has a different path, and `BROWSER_ARTIFACTS` to
override the default screenshot directory (`coverage/browser`).

## What the suite verifies

`scripts/browser/run.cjs` starts the real local Hono backend
(`backend/src/localServer.ts` in `AUTH_MODE=local` with the loopback IconFinder
fixture) on an ephemeral loopback port and serves the React editor on a second
ephemeral loopback port. Chromium blocks all non-loopback network traffic.

`scripts/browser/story-flow.cjs` runs six end-to-end scenarios:

1. **VS-1 Story lifecycle:** Local sign-in, auto-created `My First Story`,
   creating/editing/saving a draft, reopening from Dashboard and reloading,
   timeline playback, duplication, rename, publish, and clipboard share URLs.
2. **VS-14 Media upload validation and canvas integration:** Accessible
   `role="status"` validation errors for empty, unsupported, and oversized
   files; uploading a PNG image and dragging it onto the canvas; persisting
   canonical `media://image/<id>` refs across reload; audio upload failure
   recovery and live `role="progressbar"` reporting.
3. **VS-12 IconFinder search:** Debounced authenticated search against
   `/api/iconfinder/search`, decoded thumbnail rendering and drag onto canvas,
   `401` on anonymous search, and zero secret exposure.
4. **VS-16 Audio transport and HTTP 206 seeking:** Real Chromium WAV playback
   with `206 Partial Content` byte-range requests, paused timeline seek, play,
   pause, resume, stop/rewind to zero, and rewind on story replacement.
5. **VS-13 Per-story unpublish revocation:** Two browser contexts (author and a
   clean anonymous context with zero cookies/sessionStorage/tokens). Unpublishing
   Story A immediately returns `Story unavailable` and `404` with
   `Cache-Control: no-store` on Story A's copied image and audio URLs while
   Story B's shared assets remain `200`/`206`; unpublishing Story B revokes
   Story B's public URLs while the author retains full access.
6. **VS-19 Token isolation:** Confirms zero JWTs or IconFinder secrets exist in
   `localStorage`, Redux state, or the DOM, and that `auth.user` contains only
   the 5 profile fields.
