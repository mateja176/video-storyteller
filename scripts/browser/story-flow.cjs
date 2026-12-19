async function storyFlow(
  page,
  { origin, apiOrigin, artifacts, audioDuration, fixtures },
) {
  const report = [];
  const allowedOrigins = [origin, apiOrigin].filter(Boolean);
  const uploadHooks = {
    failNextUpload: false,
    delayNextUploadMs: 0,
  };
  const observedRange206Urls = [];
  const pageErrors = [];
  let anonContext = null;

  const isAllowedUrl = (url) =>
    allowedOrigins.some(
      (allowed) => url === allowed || url.startsWith(`${allowed}/`),
    );

  async function installLoopbackRoutes(ctx, withUploadHooks) {
    await ctx.route(/^https?:\/\//, async (route) => {
      const request = route.request();
      const url = request.url();
      const method = request.method();

      if (
        withUploadHooks &&
        method === 'PUT' &&
        url.startsWith(`${apiOrigin}/_local/media/upload/`)
      ) {
        if (uploadHooks.failNextUpload) {
          uploadHooks.failNextUpload = false;
          return route.fulfill({
            status: 500,
            headers: {
              'access-control-allow-origin': origin,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              error: 'injected_upload_failure',
              message: 'Injected upload failure for recovery test.',
            }),
          });
        }
        if (uploadHooks.delayNextUploadMs > 0) {
          const waitMs = uploadHooks.delayNextUploadMs;
          uploadHooks.delayNextUploadMs = 0;
          await page.waitForTimeout(waitMs);
          return route.continue();
        }
      }

      if (isAllowedUrl(url)) {
        return route.continue();
      }
      return route.abort();
    });
  }

  const context = page.context();
  await installLoopbackRoutes(context, true);

  await context.addInitScript((appOrigin) => {
    if (window.location.origin !== appOrigin) return;
    localStorage.setItem('shouldRunTour', 'false');
    window.__REDUX_DEVTOOLS_EXTENSION_COMPOSE__ = (...funcs) => (
      createStore,
    ) => (...args) => {
      const enhanced = funcs.reduceRight((acc, fn) => fn(acc), createStore);
      const store = enhanced(...args);
      window.__TEST_REDUX_STORE__ = store;
      return store;
    };
  }, origin);

  page.setDefaultTimeout(30000);
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (response) => {
    const url = response.url();
    if (
      response.status() === 206 &&
      (url.startsWith(`${apiOrigin}/_local/media/download/`) ||
        url.includes('/media/audio/'))
    ) {
      observedRange206Urls.push(url);
    }
  });

  const editor = page.locator('.canvas-wrapper [contenteditable=true]');
  const cards = page.locator('.actions-timeline .action-card');
  const mainMenu = page.locator('.main-menu');
  const sidebarButtons = page.locator('.sidebar [role="button"]');
  const toggleImagesButton = sidebarButtons.nth(1);
  const toggleAudioButton = sidebarButtons.nth(3);
  const toggleAudioUploadButton = sidebarButtons.nth(4);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const published = page.getByRole('checkbox', { name: 'Public', exact: true });
  const storyLink = (name) =>
    page.getByRole('link', { name: new RegExp(`^${name} \\(`) });

  const extractStoryId = (storyUrl) => {
    const match = /\/canvas\/([A-Za-z0-9_-]+)(?:[?#]|$)/.exec(storyUrl);
    if (!match) {
      throw new Error(`Could not extract story ID from URL: ${storyUrl}`);
    }
    return match[1];
  };

  async function readSessionToken(targetPage) {
    return targetPage.evaluate(() => {
      const raw = sessionStorage.getItem('vs_auth_session');
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.idToken ? parsed.idToken : null;
    });
  }

  async function waitForDecodedImage(targetPage, locator) {
    await locator.waitFor({ state: 'visible' });
    const handle = await locator.elementHandle();
    await targetPage.waitForFunction(
      (img) =>
        img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0,
      handle,
    );
    return handle;
  }

  async function waitForAudioReady(targetPage, locator) {
    await locator.waitFor({ state: 'attached' });
    const handle = await locator.elementHandle();
    await targetPage.waitForFunction(
      ([media, expectedDuration]) =>
        media instanceof HTMLAudioElement &&
        media.readyState >= HTMLMediaElement.HAVE_METADATA &&
        Math.abs(media.duration - expectedDuration) < 0.1,
      [handle, audioDuration],
    );
    return handle;
  }

  async function saveCurrentStory() {
    const saveButton = mainMenu.getByRole('button', {
      name: 'Save',
      exact: true,
    });
    await saveButton.click();
    await page
      .locator('.main-menu [role=button][aria-disabled=true]')
      .filter({ hasText: /^Save$/ })
      .waitFor();
    await page.waitForFunction(() => window.onbeforeunload === null);
  }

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

  async function copyShareLink(expected, screenshotPath) {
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
    if (url !== expected) {
      throw new Error(`Copied ${url}, expected ${expected}`);
    }
    if (screenshotPath) {
      await page.screenshot({ path: screenshotPath });
    }
    await mainMenu
      .getByRole('button', { name: 'New story', exact: true })
      .hover();
  }

  async function addTextBlock(content) {
    const template = page.locator('.right-drawer [draggable=true]').first();
    if (!(await template.isVisible())) {
      await button('Toggle text blocks').click();
    }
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

  async function openImagesDrawer() {
    const searchInput = page.locator('#image-library');
    if (!(await searchInput.isVisible())) {
      await toggleImagesButton.click();
      await searchInput.waitFor({ state: 'visible' });
    }
  }

  async function dragUploadedImageToCanvas(targetPosition) {
    await openImagesDrawer();
    const uploadedThumb = page.locator('.right-drawer img[alt="scene.png"]');
    if (!(await uploadedThumb.isVisible())) {
      await page.getByText('My images', { exact: true }).click();
    }
    await waitForDecodedImage(page, uploadedThumb);
    await uploadedThumb.dragTo(page.locator('.canvas-wrapper > div').first(), {
      targetPosition,
    });
    const canvasImage = page.locator('.canvas-wrapper img[alt="scene.png"]');
    await waitForDecodedImage(page, canvasImage);
    return canvasImage;
  }

  async function attachUploadedAudio() {
    const audioChoice = page.getByText('Browser Test Tone', { exact: true });
    if (!(await audioChoice.isVisible())) {
      await toggleAudioButton.click();
    }
    await audioChoice.waitFor({ state: 'visible' });
    await audioChoice.click();
  }

  async function setPublicState(storyId, nextPublic) {
    const currentlyChecked = await published.isChecked();
    if (currentlyChecked === nextPublic) return;
    const patchPromise = page.waitForResponse(
      (res) =>
        res.request().method() === 'PATCH' &&
        res.url() === `${apiOrigin}/api/stories/${storyId}` &&
        res.status() === 200,
    );
    await published.click();
    await patchPromise;
    if (nextPublic) {
      await published.and(page.locator(':checked')).waitFor();
    } else {
      await published.and(page.locator(':not(:checked)')).waitFor();
    }
  }

  const first = 'Browser test draft';
  const duplicateName = 'Browser test duplicate';
  const second = 'Browser test alternate';
  const renamed = 'Browser test renamed';
  const content = 'A saved browser test scene';

  try {
    // -------------------------------------------------------------------------
    // Scenario 1 (VS-1): Local Auth Sign-In & Story Lifecycle
    // -------------------------------------------------------------------------
    await page.goto(`${origin}/`);
    const signInButton = page
      .getByRole('main')
      .getByRole('button', { name: /Sign in/i });
    await signInButton.waitFor({ state: 'visible' });
    await signInButton.click();

    await page.waitForURL(/\/canvas\/[\w-]+$/);
    await mainMenu
      .getByRole('button', { name: 'Rename', exact: true })
      .waitFor();

    const authToken = await readSessionToken(page);
    if (!authToken) {
      throw new Error('Local auth did not persist vs_auth_session token');
    }

    const initialStoriesPayload = await page.evaluate(
      async ({ apiBase, token }) => {
        const res = await fetch(`${apiBase}/api/stories`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        return { status: res.status, body: await res.json() };
      },
      { apiBase: apiOrigin, token: authToken },
    );
    if (
      initialStoriesPayload.status !== 200 ||
      !initialStoriesPayload.body.stories.some(
        (story) => story.name === 'My First Story',
      )
    ) {
      throw new Error(
        `Auto-created initial story missing: ${JSON.stringify(
          initialStoriesPayload,
        )}`,
      );
    }
    report.push(
      'VS-1: Signed in via local auth and verified auto-created "My First Story"',
    );

    const firstUrl = await createStory(first);
    const firstStoryId = extractStoryId(firstUrl);
    await addTextBlock(content);
    await cards.nth(1).waitFor();
    await saveCurrentStory();

    await dashboard();
    await storyLink(first).click();
    await page.waitForURL(firstUrl);
    await page.reload();
    await editor.getByText(content, { exact: true }).waitFor();
    await cards.nth(1).waitFor();

    await cards.first().click({ position: { x: 15, y: 8 } });
    await editor.getByText('Hello World', { exact: true }).waitFor();
    await button('Play story').click();
    await button('Pause story').waitFor();
    await editor.getByText(content, { exact: true }).waitFor();
    await button('Play story').waitFor();
    await page.screenshot({ path: `${artifacts}/playback.png` });

    await setPublicState(firstStoryId, true);
    await copyShareLink(firstUrl);

    // Duplicate the current story.
    const dupResponse = page.waitForResponse(
      (res) =>
        res.request().method() === 'PUT' &&
        res.url().startsWith(`${apiOrigin}/api/stories/`) &&
        res.status() === 201,
    );
    await mainMenu
      .getByRole('button', { name: 'Duplicate', exact: true })
      .click();
    const duplicateInput = page.getByPlaceholder("Duplicate's name", {
      exact: true,
    });
    await duplicateInput.fill(duplicateName);
    await page
      .locator('form')
      .filter({ has: duplicateInput })
      .getByRole('button', { name: 'Duplicate', exact: true })
      .click();
    await dupResponse;

    const secondUrl = await createStory(second);
    const secondStoryId = extractStoryId(secondUrl);
    if (await published.isChecked()) {
      throw new Error('Newly created story should not start public');
    }
    await mainMenu.getByRole('button', { name: 'Rename', exact: true }).click();
    const renameField = page.getByPlaceholder('Story name', { exact: true });
    await renameField.fill(renamed);
    await page
      .locator('form')
      .filter({ has: renameField })
      .getByRole('button', { name: 'Rename', exact: true })
      .click();
    await setPublicState(secondStoryId, true);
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
    await storyLink('My First Story').waitFor();
    await storyLink(first).waitFor();
    await storyLink(duplicateName).waitFor();
    await storyLink(renamed).waitFor();
    await storyLink(second).waitFor({ state: 'hidden' });
    await page.reload();
    await storyLink(first).waitFor();
    await storyLink(duplicateName).waitFor();
    await storyLink(renamed).waitFor();
    await storyLink(second).waitFor({ state: 'hidden' });
    await page.screenshot({ path: `${artifacts}/dashboard.png` });
    report.push(
      'VS-1: Created, edited, saved, reloaded, played, duplicated, renamed, published, and copied share URLs across stories',
    );

    // -------------------------------------------------------------------------
    // Scenario 2 (VS-14): Media Upload Validation, Progress & Canvas Integration
    // -------------------------------------------------------------------------
    await storyLink(first).click();
    await page.waitForURL(firstUrl);
    const configUrl = apiOrigin + '/api/image-generation';
    await page.route(
      configUrl,
      (route) =>
        route.fulfill({
          headers: { 'Access-Control-Allow-Origin': origin },
          json: { enabled: false },
        }),
      { times: 1 },
    );
    const disabled = page.waitForResponse(configUrl);
    await openImagesDrawer();
    await disabled;
    if (await page.locator('#image-prompt').count()) throw Error('Disabled generation is visible');

    await page
      .getByRole('link', { name: 'Upload your first images', exact: true })
      .click();
    await page
      .getByRole('heading', { name: 'Upload Images', exact: true })
      .waitFor();

    const imageInput = page.locator('input[aria-label="Choose Images"]');
    await imageInput.setInputFiles([
      fixtures.emptyImage,
      fixtures.unsupportedFile,
      fixtures.oversizedImage,
    ]);
    const imageStatus = page.getByRole('status');
    await page.waitForFunction((el) => {
      const text = el.textContent || '';
      return (
        text.includes('empty.png is empty.') &&
        text.includes('unsupported.txt has an unsupported file type.') &&
        text.includes('oversized.png exceeds the 20 MiB limit.')
      );
    }, await imageStatus.elementHandle());

    await imageInput.setInputFiles([fixtures.validImage]);
    const uploadPreview = page.locator(
      'img[alt="scene.png"][src^="data:image/"]',
    );
    await waitForDecodedImage(page, uploadPreview);
    await button('Upload').click();
    await uploadPreview.waitFor({ state: 'detached' });

    await dashboard();
    await storyLink(first).click();
    await page.waitForURL(firstUrl);

    const placedImage = await dragUploadedImageToCanvas({ x: 460, y: 260 });
    const before = await placedImage.boundingBox();
    await page.mouse.move(before.x + 1, before.y + 1);
    await page.mouse.down();
    await page.mouse.move(before.x - 23, before.y - 23, { steps: 6 });
    const preview = await placedImage.boundingBox();
    if (
      preview.width <= before.width ||
      Math.abs(preview.x + preview.width - before.x - before.width) > 1 ||
      Math.abs(preview.y + preview.height - before.y - before.height) > 1
    ) {
      throw new Error(
        'Top-left resize preview moved the opposite corner: ' +
          JSON.stringify({ before, preview }),
      );
    }
    await page.mouse.up();
    const resized = await placedImage.boundingBox();
    if (
      resized.width <= before.width ||
      Math.abs(resized.x + resized.width - before.x - before.width) > 1 ||
      Math.abs(resized.y + resized.height - before.y - before.height) > 1 ||
      Math.abs(resized.width - preview.width) > 1 ||
      Math.abs(resized.height - preview.height) > 1
    ) {
      throw new Error(
        'Top-left resize moved the opposite corner: ' +
          JSON.stringify({ before, preview, resized }),
      );
    }
    await placedImage.dragTo(page.locator('.canvas-wrapper > div').first(), {
      targetPosition: { x: 260, y: 200 },
    });
    const moved = await placedImage.boundingBox();
    if (Math.abs(moved.x - resized.x) < 10 || moved.width !== resized.width) {
      throw new Error(
        'Dragging after resize failed: ' + JSON.stringify({ resized, moved }),
      );
    }
    await saveCurrentStory();
    await page.reload();
    const reloadedImage = page.locator('.canvas-wrapper img[alt="scene.png"]');
    await waitForDecodedImage(page, reloadedImage);
    const reloaded = await reloadedImage.boundingBox();
    if (
      Math.abs(reloaded.x - moved.x) > 1 ||
      Math.abs(reloaded.y - moved.y) > 1 ||
      Math.abs(reloaded.width - moved.width) > 1 ||
      Math.abs(reloaded.height - moved.height) > 1
    ) {
      throw new Error(
        'Reload did not preserve resized/dragged image geometry: ' +
          JSON.stringify({ moved, reloaded }),
      );
    }

    // Verify top-left resize and drag at non-1 canvas zoom.
    await page.mouse.move(
      reloaded.x + reloaded.width / 2,
      reloaded.y + reloaded.height / 2,
    );
    await page.mouse.wheel(0, -100);
    await page.mouse.wheel(0, -100);
    await page.locator('.actions-timeline input[name="scale"]').first().waitFor();
    await page.waitForFunction(
      () => window.panzoom && window.panzoom.getTransform().scale > 1.4,
    );
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );

    const beforeZoomResize = await reloadedImage.boundingBox();
    if (beforeZoomResize.width <= reloaded.width * 1.4) {
      throw new Error(
        'Canvas zoom did not scale image before zoomed resize: ' +
          JSON.stringify({ reloaded, beforeZoomResize }),
      );
    }
    await page.mouse.move(beforeZoomResize.x + 1, beforeZoomResize.y + 1);
    await page.mouse.down();
    await page.mouse.move(beforeZoomResize.x - 24, beforeZoomResize.y - 24, {
      steps: 6,
    });
    const zoomPreview = await reloadedImage.boundingBox();
    if (
      zoomPreview.width <= beforeZoomResize.width + 10 ||
      Math.abs(
        zoomPreview.x +
          zoomPreview.width -
          beforeZoomResize.x -
          beforeZoomResize.width,
      ) > 2 ||
      Math.abs(
        zoomPreview.y +
          zoomPreview.height -
          beforeZoomResize.y -
          beforeZoomResize.height,
      ) > 2
    ) {
      throw new Error(
        'Zoomed top-left resize preview moved the opposite corner: ' +
          JSON.stringify({ beforeZoomResize, zoomPreview }),
      );
    }
    await page.mouse.up();
    const afterZoomResize = await reloadedImage.boundingBox();
    if (
      afterZoomResize.width <= beforeZoomResize.width + 10 ||
      Math.abs(
        afterZoomResize.x +
          afterZoomResize.width -
          beforeZoomResize.x -
          beforeZoomResize.width,
      ) > 2 ||
      Math.abs(
        afterZoomResize.y +
          afterZoomResize.height -
          beforeZoomResize.y -
          beforeZoomResize.height,
      ) > 2 ||
      Math.abs(afterZoomResize.width - zoomPreview.width) > 2 ||
      Math.abs(afterZoomResize.height - zoomPreview.height) > 2
    ) {
      throw new Error(
        'Zoomed top-left resize moved the opposite corner: ' +
          JSON.stringify({ beforeZoomResize, zoomPreview, afterZoomResize }),
      );
    }
    await reloadedImage.dragTo(page.locator('.canvas-wrapper > div').first(), {
      targetPosition: { x: 560, y: 120 },
    });
    const zoomMoved = await reloadedImage.boundingBox();
    if (
      Math.abs(zoomMoved.x - afterZoomResize.x) < 10 ||
      Math.abs(zoomMoved.width - afterZoomResize.width) > 1
    ) {
      throw new Error(
        'Dragging after zoomed resize failed: ' +
          JSON.stringify({ afterZoomResize, zoomMoved }),
      );
    }
    await saveCurrentStory();
    await page.reload();
    await waitForDecodedImage(page, reloadedImage);
    await page.waitForFunction(
      () => window.panzoom && window.panzoom.getTransform().scale > 1.4,
    );
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    const afterZoomReload = await reloadedImage.boundingBox();
    if (
      Math.abs(afterZoomReload.x - zoomMoved.x) > 2 ||
      Math.abs(afterZoomReload.y - zoomMoved.y) > 2 ||
      Math.abs(afterZoomReload.width - zoomMoved.width) > 2 ||
      Math.abs(afterZoomReload.height - zoomMoved.height) > 2
    ) {
      throw new Error(
        'Reload did not preserve zoomed resized/dragged image geometry: ' +
          JSON.stringify({ zoomMoved, afterZoomReload }),
      );
    }

    const savedStoryCheck = await page.evaluate(
      async ({ apiBase, storyId, token }) => {
        const res = await fetch(`${apiBase}/api/stories/${storyId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        return { status: res.status, body: await res.json() };
      },
      { apiBase: apiOrigin, storyId: firstStoryId, token: authToken },
    );
    const imageAction = savedStoryCheck.body.story.actions.find(
      (action) =>
        action.type === 'create' &&
        action.payload &&
        action.payload.type === 'image',
    );
    const storedImageRef =
      imageAction &&
      imageAction.payload &&
      imageAction.payload.payload &&
      imageAction.payload.payload.block &&
      imageAction.payload.payload.block.downloadUrl;
    if (
      savedStoryCheck.status !== 200 ||
      typeof storedImageRef !== 'string' ||
      !/^media:\/\/image\/[A-Za-z0-9_-]+$/.test(storedImageRef)
    ) {
      throw new Error(
        `Expected canonical media://image/<id> ref in stored story, got: ${JSON.stringify(
          storedImageRef,
        )}`,
      );
    }

    // Audio upload validation, injected failure recovery, and live progressbar.
    await toggleAudioUploadButton.click();
    const audioInput = page.locator('input[aria-label="Choose audio"]');
    await audioInput.setInputFiles([
      fixtures.emptyAudio,
      fixtures.unsupportedFile,
    ]);
    const audioStatus = page.getByRole('status');
    await page.waitForFunction((el) => {
      const text = el.textContent || '';
      return (
        text.includes('empty.wav is empty.') &&
        text.includes('unsupported.txt has an unsupported file type.')
      );
    }, await audioStatus.elementHandle());

    const selectAudioFiles = async (files) => {
      await audioInput.evaluate((el) => {
        // eslint-disable-next-line no-param-reassign
        el.value = '';
      });
      await audioInput.setInputFiles(files);
    };

    uploadHooks.failNextUpload = true;
    await selectAudioFiles([fixtures.validAudio]);
    await page.waitForFunction(
      (el) =>
        (el.textContent || '').includes(
          'Could not upload browser-test-tone.wav. Choose the audio file again to retry.',
        ),
      await audioStatus.elementHandle(),
    );

    uploadHooks.delayNextUploadMs = 600;
    const audioCompletePromise = page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        res.url() === `${apiOrigin}/api/media/complete` &&
        res.status() === 201,
    );
    await selectAudioFiles([fixtures.validAudio]);
    const audioProgress = page.getByRole('progressbar', {
      name: 'Audio upload progress',
    });
    await audioProgress.waitFor({ state: 'visible' });
    await audioCompletePromise;
    await audioProgress.waitFor({ state: 'detached' });
    await toggleAudioUploadButton.click();
    report.push(
      `VS-14: Validated image/audio rejections, persisted ${storedImageRef} across reload, observed audio progressbar, and recovered cleanly from upload failure`,
    );

    // -------------------------------------------------------------------------
    // Scenario 3 (VS-46)
    await openImagesDrawer();
    const drawer = page.locator('.right-drawer');
    const prompt = drawer.getByLabel('Describe your image');
    await prompt.fill('A red rocket');
    const panel = drawer.locator('#image-library');
    if (await panel.evaluate((el) => el.scrollWidth > el.clientWidth + 1))
      throw Error('Image controls overflow the drawer');
    await drawer.locator('#image-style').selectOption('watercolor');
    const transparent = drawer.getByRole('checkbox', { name: 'Transparent background' });
    await transparent.uncheck();
    const submission = page.waitForRequest((r) => r.url() === configUrl && r.method() === 'POST');
    await drawer.getByRole('button', { name: 'Generate image' }).click();
    const payload = (await submission).postDataJSON();
    if (payload.style !== 'watercolor' || payload.transparent !== false)
      throw Error('Image options were lost');
    const generated = drawer.locator('img[alt^="Illustration-"]');
    await waitForDecodedImage(page, generated.first());
    await page.screenshot({ path: artifacts + '/generated-library.png' });
    const firstName = await generated.first().getAttribute('alt');
    await drawer.getByRole('button', { name: 'Refine ' + firstName }).click();
    await drawer.getByLabel('Describe your changes').fill('Make the rocket blue');
    await drawer.getByRole('button', { name: 'Create variation' }).click();
    await generated.nth(1).waitFor();
    const variation = generated.first();
    await waitForDecodedImage(page, variation);
    const name = await variation.getAttribute('alt');
    if (name === firstName) throw Error('Expected a new image');
    await variation.dragTo(page.locator('.canvas-wrapper > div').first(), {
      targetPosition: { x: 560, y: 260 },
    });
    const placed = page.locator('.canvas-wrapper img[alt="' + name + '"]').first();
    await waitForDecodedImage(page, placed);
    await saveCurrentStory();
    await page.reload();
    await waitForDecodedImage(page, placed);
    anonContext = await context
      .browser()
      .newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
    await installLoopbackRoutes(anonContext, false);
    const viewer = await anonContext.newPage();
    await viewer.goto(firstUrl);
    await waitForDecodedImage(
      viewer,
      viewer.locator('.canvas-wrapper img[alt="' + name + '"]').first(),
    );
    await anonContext.close();
    anonContext = null;
    const status = await page.evaluate(
      async (base) => (await fetch(base + '/api/image-generation')).status,
      apiOrigin,
    );
    if (status !== 401) throw Error('Anonymous generation access');
    report.push(
      'VS-46: Generated and refined a private image, placed it, reloaded it and verified anonymous playback.',
    );

    // Scenario 4 (VS-16): Real Chromium Audio Transport & 206 Byte-Range Seeking
    // -------------------------------------------------------------------------
    observedRange206Urls.length = 0;
    await createStory('Browser test audio');
    await attachUploadedAudio();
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

    await toggleAudioButton.click();
    const audioLocator = page.locator('.right-drawer audio').first();
    const audioElement = await waitForAudioReady(page, audioLocator);

    const audioSourceUrl = await audioElement.evaluate((media) => {
      const source = media.querySelector('source');
      return media.currentSrc || (source ? source.src : media.src);
    });
    const explicitRangeCheck = await page.evaluate(async (url) => {
      const res = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
      const buf = await res.arrayBuffer();
      return {
        status: res.status,
        contentRange: res.headers.get('content-range'),
        acceptRanges: res.headers.get('accept-ranges'),
        bytes: buf.byteLength,
      };
    }, audioSourceUrl);
    if (
      explicitRangeCheck.status !== 206 ||
      explicitRangeCheck.bytes !== 1024 ||
      !String(explicitRangeCheck.contentRange || '').startsWith('bytes 0-1023/')
    ) {
      throw new Error(
        `Expected 206 Partial Content for audio range request, got ${JSON.stringify(
          explicitRangeCheck,
        )}`,
      );
    }

    const waitForAudioPosition = (targetPage, element, seconds) =>
      targetPage.waitForFunction(
        ([media, expected]) =>
          media.paused &&
          !media.seeking &&
          Math.abs(media.currentTime - expected) < 0.08,
        [element, seconds],
      );
    const waitForAudioAdvance = (targetPage, element, fromSeconds) =>
      targetPage.waitForFunction(
        ([media, from]) =>
          !media.paused &&
          media.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          media.currentTime > from + 0.15,
        [element, fromSeconds],
      );

    await cards.nth(1).click({ position: { x: 15, y: 8 } });
    await waitForAudioPosition(page, audioElement, dwellMs / 1000);

    await button('Play story').click();
    await waitForAudioAdvance(page, audioElement, dwellMs / 1000);
    await button('Pause story').click();
    await page.waitForFunction((media) => media.paused, audioElement);
    const pausedAt = await audioElement.evaluate((media) => media.currentTime);
    if (pausedAt <= dwellMs / 1000 || pausedAt >= (2 * dwellMs) / 1000) {
      throw new Error(`Audio paused outside playing scene at ${pausedAt}s`);
    }
    await page.screenshot({ path: `${artifacts}/audio-paused.png` });

    await button('Play story').click();
    await waitForAudioAdvance(page, audioElement, pausedAt);
    await button('Stop story').click();
    await waitForAudioPosition(page, audioElement, 0);

    await button('Play story').click();
    await waitForAudioAdvance(page, audioElement, 0);
    const audioStoryUrl = page.url();
    await mainMenu
      .getByRole('button', { name: 'New story', exact: true })
      .click();
    await page
      .getByPlaceholder('New story', { exact: true })
      .fill('Browser test silent');
    const playingBeforeReplace = await audioElement.evaluate((media) => ({
      paused: media.paused,
      currentTime: media.currentTime,
    }));
    if (
      playingBeforeReplace.paused ||
      playingBeforeReplace.currentTime <= 0.15 ||
      playingBeforeReplace.currentTime >= (2 * dwellMs) / 1000
    ) {
      throw new Error(
        `Audio was not actively playing before story replacement: ${JSON.stringify(
          playingBeforeReplace,
        )}`,
      );
    }
    await button('Create').click();
    await page.waitForURL(
      (url) =>
        /^\/canvas\/[\w-]+$/.test(url.pathname) && url.href !== audioStoryUrl,
    );
    await mainMenu
      .getByRole('button', { name: 'Rename', exact: true })
      .waitFor();
    await waitForAudioPosition(page, audioElement, 0);
    await button('Play story').waitFor();
    report.push(
      `VS-16: Verified real Chromium WAV transport, HTTP 206 byte-range seeking (browser 206s=${observedRange206Urls.length}), pause/resume/stop, and rewind on story switch`,
    );

    // -------------------------------------------------------------------------
    // Scenario 5 (VS-13): True Per-Story Unpublish Revocation in Two Contexts
    // -------------------------------------------------------------------------
    async function createPublishedMediaStory(name) {
      const url = await createStory(name);
      const id = extractStoryId(url);
      await attachUploadedAudio();
      await cards.first().waitFor();
      await dragUploadedImageToCanvas({ x: 420, y: 240 });
      await cards.nth(1).waitFor();
      await cards
        .nth(0)
        .locator('input[name="duration"]')
        .fill(String(dwellMs));
      await cards
        .nth(0)
        .getByRole('button', { name: 'Save edit', exact: true })
        .click();
      await saveCurrentStory();
      await setPublicState(id, true);
      return { url, id };
    }

    const storyA = await createPublishedMediaStory('Revocation Story A');
    const storyB = await createPublishedMediaStory('Revocation Story B');

    anonContext = await context.browser().newContext({
      viewport: { width: 1440, height: 1000 },
      serviceWorkers: 'block',
    });
    await installLoopbackRoutes(anonContext, false);
    await anonContext.addInitScript((appOrigin) => {
      if (window.location.origin !== appOrigin) return;
      localStorage.setItem('shouldRunTour', 'false');
    }, origin);

    const anonPage = await anonContext.newPage();
    anonPage.setDefaultTimeout(30000);
    anonPage.on('pageerror', (error) =>
      pageErrors.push(`anon: ${error.message}`),
    );

    await anonPage.goto(storyA.url);
    const anonStorageCheck = await anonPage.evaluate(() => ({
      sessionLen: sessionStorage.length,
      cookies: document.cookie,
    }));
    if (anonStorageCheck.sessionLen !== 0 || anonStorageCheck.cookies !== '') {
      throw new Error(
        `Anonymous context was not clean: ${JSON.stringify(anonStorageCheck)}`,
      );
    }

    const anonStoryAImg = await waitForDecodedImage(
      anonPage,
      anonPage.locator('.canvas-wrapper img[alt="scene.png"]'),
    );
    const anonStoryAAudio = await waitForAudioReady(
      anonPage,
      anonPage.locator('audio').first(),
    );

    const storyAMediaUrls = {
      image: await anonStoryAImg.evaluate((el) => el.src),
      audio: await anonStoryAAudio.evaluate((el) => el.src),
    };
    if (
      !storyAMediaUrls.image.startsWith(
        `${apiOrigin}/api/public/stories/${storyA.id}/media/image/`,
      ) ||
      !storyAMediaUrls.audio.startsWith(
        `${apiOrigin}/api/public/stories/${storyA.id}/media/audio/`,
      )
    ) {
      throw new Error(
        `Unexpected public media URLs for Story A: ${JSON.stringify(
          storyAMediaUrls,
        )}`,
      );
    }

    // Verify public Story A audio supports 206 byte-range seeking and playback.
    const anonStoryARange = await anonPage.evaluate(async (url) => {
      const res = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
      return {
        status: res.status,
        contentRange: res.headers.get('content-range'),
      };
    }, storyAMediaUrls.audio);
    if (
      anonStoryARange.status !== 206 ||
      !String(anonStoryARange.contentRange || '').startsWith('bytes 0-1023/')
    ) {
      throw new Error(
        `Public Story A audio did not return 206: ${JSON.stringify(
          anonStoryARange,
        )}`,
      );
    }

    await anonPage.screenshot({ path: `${artifacts}/public-story.png` });
    await anonPage
      .locator('.actions-timeline .action-card')
      .first()
      .click({ position: { x: 15, y: 8 } });
    await anonPage
      .getByRole('button', { name: 'Play story', exact: true })
      .click();
    await waitForAudioAdvance(anonPage, anonStoryAAudio, 0);
    await anonPage
      .getByRole('button', { name: 'Pause story', exact: true })
      .click();
    await anonPage.waitForFunction((media) => media.paused, anonStoryAAudio);

    // Author unpublishes Story A while Story B stays public.
    await dashboard();
    await storyLink('Revocation Story A').click();
    await page.waitForURL(storyA.url);
    await setPublicState(storyA.id, false);

    // Anonymous viewer immediately sees Story A unavailable and copied URLs return 404 no-store.
    await anonPage.reload();
    await anonPage
      .getByRole('alert')
      .getByText('Story unavailable', { exact: true })
      .waitFor();
    await anonPage.screenshot({ path: `${artifacts}/revoked-story.png` });

    const storyARevokedChecks = await anonPage.evaluate(async (urls) => {
      const imgRes = await fetch(urls.image);
      const audRes = await fetch(urls.audio, {
        headers: { Range: 'bytes=0-1023' },
      });
      return {
        image: {
          status: imgRes.status,
          cacheControl: imgRes.headers.get('cache-control') || '',
        },
        audio: {
          status: audRes.status,
          cacheControl: audRes.headers.get('cache-control') || '',
        },
      };
    }, storyAMediaUrls);
    if (
      storyARevokedChecks.image.status !== 404 ||
      !storyARevokedChecks.image.cacheControl.includes('no-store') ||
      storyARevokedChecks.audio.status !== 404 ||
      !storyARevokedChecks.audio.cacheControl.includes('no-store')
    ) {
      throw new Error(
        `Expected 404 + Cache-Control: no-store for unpublished Story A media, got ${JSON.stringify(
          storyARevokedChecks,
        )}`,
      );
    }

    // Anonymous viewer opens Story B and verifies shared image & audio STILL load (200 / 206).
    await anonPage.goto(storyB.url);
    const anonStoryBImg = await waitForDecodedImage(
      anonPage,
      anonPage.locator('.canvas-wrapper img[alt="scene.png"]'),
    );
    const anonStoryBAudio = await waitForAudioReady(
      anonPage,
      anonPage.locator('audio').first(),
    );
    const storyBMediaUrls = {
      image: await anonStoryBImg.evaluate((el) => el.src),
      audio: await anonStoryBAudio.evaluate((el) => el.src),
    };
    const storyBActiveChecks = await anonPage.evaluate(async (urls) => {
      const imgRes = await fetch(urls.image);
      const audRes = await fetch(urls.audio, {
        headers: { Range: 'bytes=0-1023' },
      });
      return {
        imageStatus: imgRes.status,
        audioStatus: audRes.status,
      };
    }, storyBMediaUrls);
    if (
      storyBActiveChecks.imageStatus !== 200 ||
      storyBActiveChecks.audioStatus !== 206
    ) {
      throw new Error(
        `Expected Story B media to remain accessible (200/206) after Story A unpublish, got ${JSON.stringify(
          storyBActiveChecks,
        )}`,
      );
    }

    // Author unpublishes Story B -> Story B public media immediately returns 404.
    await dashboard();
    await storyLink('Revocation Story B').click();
    await page.waitForURL(storyB.url);
    await setPublicState(storyB.id, false);

    const storyBRevokedChecks = await anonPage.evaluate(async (urls) => {
      const imgRes = await fetch(urls.image);
      const audRes = await fetch(urls.audio, {
        headers: { Range: 'bytes=0-1023' },
      });
      return {
        image: {
          status: imgRes.status,
          cacheControl: imgRes.headers.get('cache-control') || '',
        },
        audio: {
          status: audRes.status,
          cacheControl: audRes.headers.get('cache-control') || '',
        },
      };
    }, storyBMediaUrls);
    if (
      storyBRevokedChecks.image.status !== 404 ||
      !storyBRevokedChecks.image.cacheControl.includes('no-store') ||
      storyBRevokedChecks.audio.status !== 404 ||
      !storyBRevokedChecks.audio.cacheControl.includes('no-store')
    ) {
      throw new Error(
        `Expected 404 + Cache-Control: no-store for unpublished Story B media, got ${JSON.stringify(
          storyBRevokedChecks,
        )}`,
      );
    }

    await anonPage.reload();
    await anonPage
      .getByRole('alert')
      .getByText('Story unavailable', { exact: true })
      .waitFor();
    await anonContext.close();
    anonContext = null;

    // Author still loads and plays both assets cleanly on unpublished Story B.
    await page.reload();
    await waitForDecodedImage(
      page,
      page.locator('.canvas-wrapper img[alt="scene.png"]'),
    );
    const ownerAudio = await waitForAudioReady(
      page,
      page.locator('audio').first(),
    );
    await cards.first().click({ position: { x: 15, y: 8 } });
    await button('Play story').click();
    await waitForAudioAdvance(page, ownerAudio, 0);
    await button('Stop story').click();
    await waitForAudioPosition(page, ownerAudio, 0);
    report.push(
      'VS-13: Proved true per-story unpublish media revocation in two browser contexts (Story A 404 no-store while Story B stayed 200/206; then Story B 404 while author retained access)',
    );

    // -------------------------------------------------------------------------
    // Scenario 6 (VS-45): Draft.js Rich Text Round Trip (Reload + Public Share)
    // -------------------------------------------------------------------------
    const richTextStoryUrl = await createStory('Browser test rich text');
    const richTextStoryId = extractStoryId(richTextStoryUrl);
    const richTextContent = 'Styled rich text scene';

    const textTemplate = page
      .locator('.right-drawer [draggable=true]')
      .filter({ has: page.locator('[contenteditable=true]') })
      .first();
    if (!(await textTemplate.isVisible())) {
      await button('Toggle text blocks').click();
      await textTemplate.waitFor({ state: 'visible' });
    }
    await textTemplate.dragTo(page.locator('.canvas-wrapper > div').first(), {
      sourcePosition: { x: 4, y: 4 },
      targetPosition: { x: 380, y: 220 },
    });
    await editor.getByText('Hello World', { exact: true }).waitFor();
    await editor.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText(richTextContent);
    await editor.getByText(richTextContent, { exact: true }).waitFor();

    await page.keyboard.press('Control+a');
    await button('Bold').click();

    await button('initial').click();
    const xLargeItem = page.getByRole('menuitem', {
      name: 'x-large',
      exact: true,
    });
    await xLargeItem.waitFor({ state: 'visible' });
    await xLargeItem.click();
    await xLargeItem.waitFor({ state: 'hidden' });

    await button('Color').click();
    const redSwatch = page.locator('.github-picker [title="#B80000"]');
    await redSwatch.waitFor({ state: 'visible' });
    await redSwatch.click();
    await redSwatch.waitFor({ state: 'hidden' });

    await button('Block type').click();
    const blockquoteItem = page.getByRole('menuitem', {
      name: 'Blockquote',
      exact: true,
    });
    await blockquoteItem.waitFor({ state: 'visible' });
    await blockquoteItem.click();
    await blockquoteItem.waitFor({ state: 'hidden' });

    await page
      .locator('.canvas-wrapper')
      .click({ position: { x: 80, y: 80 } });
    await cards.nth(1).waitFor();

    const richTextSavePromise = page.waitForResponse(
      (res) =>
        res.request().method() === 'PUT' &&
        res.url() === `${apiOrigin}/api/stories/${richTextStoryId}` &&
        res.status() === 200,
    );
    await saveCurrentStory();
    await richTextSavePromise;

    await page.reload();
    await editor.getByText(richTextContent, { exact: true }).waitFor();

    const savedRichTextPayload = await page.evaluate(
      async ({ apiBase, storyId, token }) => {
        const res = await fetch(`${apiBase}/api/stories/${storyId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        return { status: res.status, body: await res.json() };
      },
      { apiBase: apiOrigin, storyId: richTextStoryId, token: authToken },
    );
    const editTextAction =
      savedRichTextPayload.status === 200 &&
      savedRichTextPayload.body &&
      savedRichTextPayload.body.story &&
      Array.isArray(savedRichTextPayload.body.story.actions)
        ? savedRichTextPayload.body.story.actions.find(
            (action) => action.type === 'update/editText',
          )
        : null;
    const savedRawState =
      editTextAction &&
      editTextAction.payload &&
      editTextAction.payload.payload &&
      editTextAction.payload.payload.block &&
      editTextAction.payload.payload.block.editorState;
    const savedBlock =
      savedRawState &&
      Array.isArray(savedRawState.blocks) &&
      savedRawState.blocks[0];
    const savedStyles =
      savedBlock && Array.isArray(savedBlock.inlineStyleRanges)
        ? savedBlock.inlineStyleRanges
            .filter(
              (range) =>
                range.offset === 0 && range.length === richTextContent.length,
            )
            .map((range) => range.style)
        : [];
    if (
      savedRichTextPayload.status !== 200 ||
      !savedBlock ||
      savedBlock.text !== richTextContent ||
      savedBlock.type !== 'blockquote' ||
      !savedStyles.includes('BOLD') ||
      !savedStyles.includes('#b80000') ||
      !savedStyles.includes('x-large')
    ) {
      throw new Error(
        `Saved story API payload missing expected RawDraftContentState: ${JSON.stringify(
          { status: savedRichTextPayload.status, savedRawState },
        )}`,
      );
    }

    async function assertRenderedRichText(targetPage, label) {
      const targetText = targetPage
        .locator('.canvas-wrapper [contenteditable=true]')
        .getByText(richTextContent, { exact: true });
      await targetText.waitFor({ state: 'visible' });
      const renderedStyles = await targetText.evaluate((el) => {
        const styledSpan = el.closest('span[style]') || el.parentElement;
        const computed = window.getComputedStyle(styledSpan || el);
        return {
          inBlockquote: Boolean(el.closest('.RichEditor-blockquote')),
          fontWeight: computed.fontWeight,
          color: computed.color,
          inlineFontSize: styledSpan ? styledSpan.style.fontSize : '',
        };
      });
      const isBold =
        renderedStyles.fontWeight === 'bold' ||
        Number(renderedStyles.fontWeight) >= 700;
      if (
        !renderedStyles.inBlockquote ||
        !isBold ||
        renderedStyles.color !== 'rgb(184, 0, 0)' ||
        renderedStyles.inlineFontSize !== 'x-large'
      ) {
        throw new Error(
          `Rendered rich text styles missing in ${label}: ${JSON.stringify(
            renderedStyles,
          )}`,
        );
      }
    }

    await assertRenderedRichText(page, 'reloaded Canvas editor');

    await setPublicState(richTextStoryId, true);
    anonContext = await context.browser().newContext({
      viewport: { width: 1440, height: 1000 },
      serviceWorkers: 'block',
    });
    await installLoopbackRoutes(anonContext, false);
    await anonContext.addInitScript((appOrigin) => {
      if (window.location.origin !== appOrigin) return;
      localStorage.setItem('shouldRunTour', 'false');
    }, origin);
    const richTextAnonPage = await anonContext.newPage();
    richTextAnonPage.setDefaultTimeout(30000);
    richTextAnonPage.on('pageerror', (error) =>
      pageErrors.push(`anon-richtext: ${error.message}`),
    );
    await richTextAnonPage.goto(richTextStoryUrl);
    await assertRenderedRichText(richTextAnonPage, 'public shared view');
    await anonContext.close();
    anonContext = null;

    report.push(
      'VS-45: Verified Draft.js rich text (BOLD, #b80000, x-large, blockquote) round-trip across PUT/GET API RawDraftContentState, Canvas reload, and unauthenticated public share',
    );

    // -------------------------------------------------------------------------
    // Scenario 7 (VS-19): Token & Secret Isolation
    // -------------------------------------------------------------------------
    const isolation = await page.evaluate(() => {
      const jwtRegex = /eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/;
      const forbiddenSecrets = [
      ];
      const secretKeyNames = new Set([
        'idtoken',
        'id_token',
        'accesstoken',
        'access_token',
        'refreshtoken',
        'refresh_token',
        'ststokenmanager',
        'client_secret',
        'code_verifier',
        'codeverifier',
      ]);

      const rawSession = sessionStorage.getItem('vs_auth_session');
      const parsedSession = rawSession ? JSON.parse(rawSession) : null;
      const activeToken = parsedSession && parsedSession.idToken;
      const firebaseSessionKeys = Object.keys(sessionStorage).filter((key) =>
        key.toLowerCase().includes('firebase'),
      );

      const localEntries = Object.keys(localStorage).map((key) => [
        key,
        localStorage.getItem(key) || '',
      ]);
      const localTokenLeak = localEntries.some(
        ([key, value]) =>
          /token|auth|secret|firebase/i.test(key) ||
          jwtRegex.test(value) ||
          (activeToken && value.includes(activeToken)),
      );

      const reduxStore = window.__TEST_REDUX_STORE__;
      const reduxState = reduxStore ? reduxStore.getState() : null;
      const reduxJson = reduxState ? JSON.stringify(reduxState) : '';
      const reduxSecretKeysFound = [];
      const walk = (node, path) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach((item, index) => walk(item, `${path}[${index}]`));
          return;
        }
        for (const [key, value] of Object.entries(node)) {
          const nextPath = path ? `${path}.${key}` : key;
          if (secretKeyNames.has(key.toLowerCase())) {
            reduxSecretKeysFound.push(nextPath);
          }
          walk(value, nextPath);
        }
      };
      walk(reduxState, '');

      const authUserKeys =
        reduxState && reduxState.auth && reduxState.auth.user
          ? Object.keys(reduxState.auth.user).sort()
          : [];
      const domHtml = document.documentElement.innerHTML;

      return {
        hasActiveToken: Boolean(activeToken),
        firebaseSessionKeys,
        localTokenLeak,
        hasReduxStore: Boolean(reduxStore),
        authUserKeys,
        reduxSecretKeysFound,
        reduxHasJwt:
          jwtRegex.test(reduxJson) ||
          (Boolean(activeToken) && reduxJson.includes(activeToken)),
        reduxHasForbiddenSecret: forbiddenSecrets.some((secret) =>
          reduxJson.includes(secret),
        ),
        domHasTokenOrSecret:
          (Boolean(activeToken) && domHtml.includes(activeToken)) ||
          forbiddenSecrets.some((secret) => domHtml.includes(secret)),
      };
    });

    const expectedUserKeys = [
      'displayName',
      'email',
      'phoneNumber',
      'photoURL',
      'uid',
    ];
    if (
      !isolation.hasActiveToken ||
      !isolation.hasReduxStore ||
      isolation.firebaseSessionKeys.length > 0 ||
      isolation.localTokenLeak ||
      isolation.reduxSecretKeysFound.length > 0 ||
      isolation.reduxHasJwt ||
      isolation.reduxHasForbiddenSecret ||
      isolation.domHasTokenOrSecret ||
      JSON.stringify(isolation.authUserKeys) !==
        JSON.stringify(expectedUserKeys)
    ) {
      throw new Error(
        `VS-19 token/secret isolation check failed: ${JSON.stringify(
          isolation,
        )}`,
      );
    }
    report.push(
      'VS-19: Verified zero JWTs/secrets in localStorage, Redux state, or DOM, and 5-field allowlisted auth.user',
    );

    if (pageErrors.length) {
      throw new Error(`Uncaught browser errors: ${pageErrors.join('; ')}`);
    }
    return [...report, 'AWS-5 browser suite passed'].join('\n');
  } catch (error) {
    if (anonContext) {
      await anonContext.close().catch(() => {});
    }
    await page
      .screenshot({ path: `${artifacts}/failure.png`, timeout: 5000 })
      .catch(() => {});
    throw new Error(
      [...report, `URL: ${page.url()}`, ...pageErrors, String(error)].join(
        '\n',
      ),
    );
  }
}

module.exports = { storyFlow };
