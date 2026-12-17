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
  { origin, firestoreOrigin, artifacts, apiKey, account },
) {
  const report = [];
  const { uid, email, displayName } = account;

  const context = page.context();
  await context.route('**/*', (route) => {
    const url = route.request().url();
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
      return route.fulfill({
        json: {
          users: [{ localId: uid, email, displayName, emailVerified: true }],
        },
        headers: { 'access-control-allow-origin': origin },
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

  page.setDefaultTimeout(12000);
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
    if (pageErrors.length)
      throw new Error(`Uncaught browser errors: ${pageErrors.join('; ')}`);
    return [...report, 'VS-1 browser scenario passed'].join('\n');
  } catch (error) {
    await page
      .screenshot({ path: `${artifacts}/failure.png`, timeout: 5000 })
      .catch(() => {});
    throw new Error([...report, ...pageErrors, String(error)].join('\n'));
  }
}

module.exports = { makeAccount, storyFlow };
