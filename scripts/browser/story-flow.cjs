const { randomUUID } = require('node:crypto');

function makeAccount(projectId) {
  const uid = `browser-test-${randomUUID()}`;
  const email = 'browser-test-author@example.invalid';
  const displayName = 'Browser Test Author';
  const now = Math.floor(Date.now() / 1000);
  const jwtPart = (value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = [
    jwtPart({ alg: 'none', kid: 'fakekid' }),
    jwtPart({
      sub: uid,
      user_id: uid,
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      iat: now,
      exp: now + 3600,
    }),
    '',
  ].join('.');
  return { uid, email, displayName, token };
}

async function storyFlow(
  page,
  {
    origin,
    firestoreOrigin,
    artifacts,
    apiKey,
    storageBucket,
    account,
    audioFixture,
  },
) {
  const report = [];
  const { uid, email, displayName } = account;
  const audioId = 'browser-test-tone.wav';
  const audioPath = `audio/${uid}/${audioId}`;
  const storageListUrl = `https://firebasestorage.googleapis.com/v0/b/${storageBucket}/o`;
  const storageObjectUrl = `${storageListUrl}/${encodeURIComponent(audioPath)}`;
  const cors = {
    'access-control-allow-origin': origin,
    'access-control-allow-headers':
      'authorization, content-type, range, x-firebase-gmpid, x-firebase-storage-version',
    'access-control-allow-methods': 'GET, HEAD, OPTIONS, POST',
  };

  const context = page.context();
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = request.url();
    const method = request.method();
    const [endpoint, query = ''] = url.split('?');
    const params = query.split('&');
    if (
      endpoint === storageListUrl &&
      params.includes(`prefix=${encodeURIComponent(`audio/${uid}/`)}`)
    ) {
      if (method === 'OPTIONS') {
        return route.fulfill({ status: 204, headers: cors });
      }
      return route.fulfill({
        json: { items: [{ name: audioPath }] },
        headers: cors,
      });
    }
    if (endpoint === storageObjectUrl) {
      if (method === 'OPTIONS') {
        return route.fulfill({ status: 204, headers: cors });
      }
      if (params.includes('alt=media')) {
        const response = await route.fetch({ url: audioFixture.url });
        return route.fulfill({ response });
      }
      return route.fulfill({
        json: {
          bucket: storageBucket,
          name: audioPath,
          contentType: 'audio/wav',
          updated: '2026-01-01T00:00:00.000Z',
          metadata: { name: audioId },
          downloadTokens: 'browser-test-fixture',
        },
        headers: cors,
      });
    }
    if (url.startsWith(`${origin}/`) || url.startsWith(`${firestoreOrigin}/`)) {
      return route.continue();
    }
    if (
      /^https:\/\/(?:www\.googleapis\.com|identitytoolkit\.googleapis\.com)\//.test(
        url,
      ) &&
      /\/(?:getAccountInfo|accounts:lookup)\?/.test(url) &&
      url.endsWith(`?key=${apiKey}`)
    ) {
      if (method === 'OPTIONS') {
        return route.fulfill({ status: 204, headers: cors });
      }
      return route.fulfill({
        json: {
          users: [{ localId: uid, email, displayName, emailVerified: true }],
        },
        headers: cors,
      });
    }
    return route.abort();
  });

  // Firebase Auth 7 restores its user from session storage and looks up the account.
  await context.addInitScript(
    ({ origin, apiKey, uid, email, displayName, token }) => {
      if (window.location.origin !== origin) return;
      localStorage.setItem('shouldRunTour', 'false');
      sessionStorage.setItem(
        `firebase:authUser:${apiKey}:[DEFAULT]`,
        JSON.stringify({
          uid,
          email,
          emailVerified: true,
          displayName,
          apiKey,
          appName: '[DEFAULT]',
          providerData: [],
          stsTokenManager: { accessToken: token, refreshToken: 'fixture' },
        }),
      );
    },
    { origin, apiKey, ...account },
  );

  page.setDefaultTimeout(30000);
  const editor = page.locator('.canvas-wrapper [contenteditable=true]');
  const cards = page.locator('.actions-timeline .action-card');
  const mainMenu = page.locator('.main-menu');
  const button = (name) => page.getByRole('button', { name, exact: true });
  const published = page.getByRole('checkbox', { name: 'Public', exact: true });
  const storyLink = (name) =>
    page.getByRole('link', { name: new RegExp(`^${name} \\(`) });

  async function dashboard() {
    await button('Menu').click();
    await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
    await page.getByRole('heading', { name: 'Stories' }).waitFor();
    await page.locator('.canvas-wrapper').waitFor({ state: 'detached' });
  }

  async function createStory(name) {
    const oldUrl = page.url();
    await mainMenu
      .getByRole('button', { name: 'New story', exact: true })
      .click();
    await page.getByPlaceholder('New story', { exact: true }).fill(name);
    await button('Create').click();
    await page.waitForURL(
      (url) => /^\/canvas\/[\w-]+$/.test(url.pathname) && url.href !== oldUrl,
    );
    await mainMenu
      .getByRole('button', { name: 'Rename', exact: true })
      .waitFor();
    return page.url();
  }

  async function copyShareLink(expected, screenshot) {
    await published.and(page.locator(':checked')).waitFor();
    const dial = button('Share options');
    await page.evaluate(() => navigator.clipboard.writeText('pending share'));
    await dial.hover();
    await page
      .getByRole('menuitem', { name: 'Copy link', exact: true })
      .locator('svg')
      .click();
    await page.getByText('Link to story copied', { exact: true }).waitFor();
    const url = await page.evaluate(() => navigator.clipboard.readText());
    if (url !== expected)
      throw new Error(`Copied ${url}, expected ${expected}`);
    if (screenshot) await page.screenshot({ path: screenshot });
    await mainMenu
      .getByRole('button', { name: 'New story', exact: true })
      .hover();
  }

  async function addTextBlock(content) {
    const template = page.locator('.right-drawer [draggable=true]');
    if (!(await template.isVisible()))
      await button('Toggle text blocks').click();
    await template.dragTo(page.locator('.canvas-wrapper > div').first(), {
      sourcePosition: { x: 4, y: 4 },
      targetPosition: { x: 380, y: 220 },
    });
    await editor.getByText('Hello World', { exact: true }).waitFor();
    await editor.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText(content);
    await page
      .locator('.canvas-wrapper')
      .click({ position: { x: 650, y: 230 } });
    await editor.getByText(content, { exact: true }).waitFor();
  }

  async function verifyAudioTransport() {
    await createStory('Browser test audio');
    const toggleAudio = page.getByTitle('Toggle open audio', { exact: true });
    const audioChoice = page.getByText('Browser Test Tone', { exact: true });
    await toggleAudio.click();
    await audioChoice.click();
    await cards.first().waitFor();
    await addTextBlock('A scene with audio');
    await cards.nth(2).waitFor();

    const dwellMs = 5000;
    for (const index of [0, 1]) {
      const card = cards.nth(index);
      await card.locator('input[name="duration"]').fill(String(dwellMs));
      await card
        .getByRole('button', { name: 'Save edit', exact: true })
        .click();
    }

    await toggleAudio.click();
    const audio = page.locator(`audio[id="${audioId}"]`);
    const element = await audio.elementHandle();
    await page.waitForFunction(
      ([media, duration]) =>
        media instanceof HTMLAudioElement &&
        media.readyState >= HTMLMediaElement.HAVE_METADATA &&
        Math.abs(media.duration - duration) < 0.05,
      [element, audioFixture.duration],
    );
    const waitForPosition = (seconds) =>
      page.waitForFunction(
        ([media, expected]) =>
          media.paused &&
          !media.seeking &&
          Math.abs(media.currentTime - expected) < 0.05,
        [element, seconds],
      );
    const waitForAdvance = (fromSeconds) =>
      page.waitForFunction(
        ([media, from]) =>
          !media.paused &&
          media.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          media.currentTime > from + 0.15,
        [element, fromSeconds],
      );

    await cards.nth(1).click({ position: { x: 15, y: 8 } });
    await waitForPosition(dwellMs / 1000);
    report.push(
      'Sought to 5 seconds through a timeline card while audio was paused',
    );

    await button('Play story').click();
    await waitForAdvance(dwellMs / 1000);
    await button('Pause story').click();
    await page.waitForFunction((media) => media.paused, element);
    const pausedAt = await element.evaluate((media) => media.currentTime);
    if (pausedAt <= dwellMs / 1000 || pausedAt >= (2 * dwellMs) / 1000) {
      throw new Error(`Audio paused outside the playing scene at ${pausedAt}s`);
    }
    await page.screenshot({ path: `${artifacts}/audio-paused.png` });

    await button('Play story').click();
    await waitForAdvance(pausedAt);
    await button('Stop story').click();
    await waitForPosition(0);
    report.push(
      'Played and paused real Chromium audio, resumed from the paused position, and stopped at zero',
    );

    await button('Play story').click();
    await waitForAdvance(0);
    const audioUrl = page.url();
    await mainMenu
      .getByRole('button', { name: 'New story', exact: true })
      .click();
    await page
      .getByPlaceholder('New story', { exact: true })
      .fill('Browser test silent');
    const playingBeforeReplace = await element.evaluate((media) => ({
      paused: media.paused,
      currentTime: media.currentTime,
    }));
    if (
      playingBeforeReplace.paused ||
      playingBeforeReplace.currentTime <= 0.15 ||
      playingBeforeReplace.currentTime >= (2 * dwellMs) / 1000
    ) {
      throw new Error(
        `Audio was not actively playing before story replacement (${JSON.stringify(
          playingBeforeReplace,
        )})`,
      );
    }
    await button('Create').click();
    await page.waitForURL(
      (url) => /^\/canvas\/[\w-]+$/.test(url.pathname) && url.href !== audioUrl,
    );
    await mainMenu
      .getByRole('button', { name: 'Rename', exact: true })
      .waitFor();
    await waitForPosition(0);
    await button('Play story').waitFor();
    report.push(
      'Replaced the active story while playing and verified the outgoing audio paused and rewound to zero',
    );
  }

  const first = 'Browser test draft';
  const second = 'Browser test alternate';
  const renamed = 'Browser test renamed';
  const content = 'A saved browser test scene';
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  try {
    await page.goto(`${origin}/canvas`);
    await page.waitForURL(/\/canvas\/[\w-]+$/);
    const firstUrl = await createStory(first);
    report.push(`Created ${first} at ${firstUrl}`);

    await addTextBlock(content);
    await cards.nth(1).waitFor();
    const save = mainMenu.getByRole('button', { name: 'Save', exact: true });
    await save.click();
    await page
      .locator('.main-menu [role=button][aria-disabled=true]')
      .filter({ hasText: /^Save$/ })
      .waitFor();
    report.push(
      'Dragged a text block onto the canvas, edited it and saved both actions',
    );

    await dashboard();
    await storyLink(first).click();
    await page.waitForURL(firstUrl);
    await page.reload();
    await editor.getByText(content, { exact: true }).waitFor();
    await cards.nth(1).waitFor();
    report.push(
      'Reopened the story from the dashboard and restored text and timeline after reload',
    );

    await cards.first().click({ position: { x: 15, y: 8 } });
    await editor.getByText('Hello World', { exact: true }).waitFor();
    await button('Play story').click();
    await button('Pause story').waitFor();
    await editor.getByText(content, { exact: true }).waitFor();
    await button('Play story').waitFor();
    report.push(
      'Played from the first timeline action through the saved text edit',
    );
    await page.screenshot({ path: `${artifacts}/playback.png` });
    await published.check();
    await copyShareLink(firstUrl);

    // Creating a second story changes the selection in the mounted editor.
    const secondUrl = await createStory(second);
    if (await published.isChecked())
      throw new Error('The new story is already public');
    await mainMenu.getByRole('button', { name: 'Rename', exact: true }).click();
    const renameField = page.getByPlaceholder('Story name', { exact: true });
    await renameField.fill(renamed);
    await page
      .locator('form')
      .filter({ has: renameField })
      .getByRole('button', {
        name: 'Rename',
        exact: true,
      })
      .click();
    await published.check();
    await copyShareLink(secondUrl, `${artifacts}/share.png`);

    await dashboard();
    await storyLink(first).click();
    await page.waitForURL(firstUrl);
    await copyShareLink(firstUrl);
    await dashboard();
    await storyLink(renamed).click();
    await page.waitForURL(secondUrl);
    await copyShareLink(secondUrl);
    await dashboard();
    await storyLink(first).waitFor();
    await storyLink(renamed).waitFor();
    await storyLink(second).waitFor({ state: 'hidden' });
    await page.reload();
    await storyLink(first).waitFor();
    await storyLink(renamed).waitFor();
    await storyLink(second).waitFor({ state: 'hidden' });
    await page.screenshot({ path: `${artifacts}/dashboard.png` });
    report.push(
      'Switched stories, verified both stayed public on reopen and copied each exact URL after renaming only the selected story',
    );
    await storyLink(first).click();
    await page.waitForURL(firstUrl);
    await verifyAudioTransport();
    if (pageErrors.length)
      throw new Error(`Uncaught browser errors: ${pageErrors.join('; ')}`);
    return [...report, 'VS-1 browser scenario passed'].join('\n');
  } catch (error) {
    const audioDebug = await page
      .evaluate((id) => {
        const media = document.querySelector(`audio[id="${id}"]`);
        if (!media) return 'audio: none';
        const seekable = [];
        for (let i = 0; i < media.seekable.length; i += 1) {
          seekable.push([media.seekable.start(i), media.seekable.end(i)]);
        }
        return `audio: readyState=${media.readyState} paused=${
          media.paused
        } seeking=${media.seeking} currentTime=${media.currentTime} duration=${
          media.duration
        } seekable=${JSON.stringify(seekable)}`;
      }, audioId)
      .catch(() => 'audio: unavailable');
    await page
      .screenshot({ path: `${artifacts}/failure.png`, timeout: 5000 })
      .catch(() => {});
    throw new Error(
      [
        ...report,
        `URL: ${page.url()}`,
        audioDebug,
        ...pageErrors,
        String(error),
      ].join('\n'),
    );
  }
}

module.exports = { makeAccount, storyFlow };
