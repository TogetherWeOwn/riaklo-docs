import assert from 'node:assert/strict';
import { assertFocused, downloadWithKeyboard, runEditorAudit, tabTo } from './a11y-site.mjs';

await runEditorAudit(async ({ page, context, open, audit, access, holdNextSave }) => {
  const draft = '# Synthetic accessibility document';
  const editor = page.getByRole('textbox', { name: 'Document Markdown' });
  const status = page.getByRole('status', { includeHidden: true });
  const create = page.getByRole('button', { name: 'Create document', exact: true });
  const save = page.getByRole('button', { name: 'Save changes', exact: true });
  const exports = page.getByRole('navigation', { name: 'Export saved document' });

  await editor.waitFor();
  await audit('New document');
  const hydration = Promise.withResolvers();
  const appScripts = url => url.pathname.startsWith('/_app/') && url.pathname.endsWith('.js');
  await page.route(appScripts, async route => {
    await hydration.promise;
    await route.continue();
  });
  try {
    await page.reload({ waitUntil: 'commit' });
    await editor.waitFor();
    await tabTo(page, editor);
    await page.keyboard.insertText(draft);
  } finally {
    hydration.resolve();
  }
  await status.filter({ hasText: /^Unsaved changes$/ }).waitFor();
  await page.unroute(appScripts);
  assert.equal(await editor.inputValue(), draft);
  await tabTo(page, create);
  const createRequest = url => url.search === '?/save';
  await page.route(createRequest, route => route.continue({
    url: route.request().url() + '&document=invalid'
  }), { times: 1 });
  await page.keyboard.press('Enter');
  const denied = page.getByRole('alert').filter({ hasText: 'The request could not be completed.' });
  await denied.waitFor();
  assert.match(await denied.textContent(), /Request ID [a-f0-9-]{36}/);
  assert.equal(await editor.inputValue(), draft);
  await assertFocused(create);

  await page.route(createRequest, route => route.abort('failed'), { times: 1 });
  await page.keyboard.press('Enter');
  const failure = page.getByRole('alert').filter({ hasText: 'The save could not be confirmed.' });
  await failure.waitFor();
  assert.match(await failure.textContent(), /Create document failed\..*Editor request ID [a-f0-9-]{36}/);
  assert.equal(await editor.inputValue(), draft);
  const retry = page.getByRole('button', { name: 'Retry creating document', exact: true });
  await assertFocused(retry);
  await page.reload();
  await page.getByRole('alert').filter({ hasText: 'Your previous save was interrupted.' }).waitFor();
  assert.equal(await editor.inputValue(), draft);
  await tabTo(page, retry);
  const allowSave = holdNextSave();
  try {
    await page.keyboard.press('Enter');
    await status.filter({ hasText: /^Saving…$/ }).waitFor();
    await assertFocused(create);
  } finally {
    allowSave();
  }
  await status.filter({ hasText: /^Saved$/ }).waitFor();
  await assertFocused(save);
  await audit('Saved document');

  for (const [label, filename, content] of [
    ['Export text', 'document.txt', 'Synthetic accessibility document'],
    ['Export Markdown', 'document.md', draft],
    ['Export HTML', 'document.html', '<h1>Synthetic accessibility document</h1>']
  ]) {
    const downloaded = await downloadWithKeyboard(page, exports.getByRole('link', { name: label }), filename);
    assert.ok(downloaded.includes(content), filename);
  }

  await page.emulateMedia({ colorScheme: 'dark' });
  await audit('Saved document in dark mode');
  await page.setViewportSize({ width: 1280, height: 800 });
  await audit('Saved document at desktop width');
  await page.setViewportSize({ width: 320, height: 800 });

  const saveRequest = url => url.search.startsWith('?/save');
  const deliver = async route => {
    const request = route.request();
    const ok = await page.evaluate(async ([url, body]) =>
      (await fetch(url, { method: 'POST', body: new URLSearchParams(body) })).ok, [request.url(), request.postData()]);
    assert.equal(ok, true);
  };
  // A browser repeats a request once when a reused connection drops before the reply.
  await page.route(saveRequest, async route => {
    await deliver(route);
    await route.continue();
  }, { times: 1 });
  await editor.fill(draft + '\n\nSent twice');
  await save.click();
  await status.filter({ hasText: /^Saved$/ }).waitFor();
  const loseReply = () => page.route(saveRequest, async route => {
    await deliver(route);
    await route.abort('failed');
  }, { times: 1 });
  const saved = status.filter({ hasText: /^Saved$/ });
  const scriptsReady = target => target.waitForLoadState('networkidle');
  const retrySave = page.getByRole('button', { name: 'Retry save', exact: true });
  const conflictOn = target => target.getByRole('alert').filter({ hasText: 'A newer revision exists' });
  const stored = draft + '\n\nStored without a reply';
  const longer = stored + '\n\nWritten before the retry';
  await loseReply();
  await editor.fill(stored);
  await save.click();
  await failure.waitFor();
  await editor.fill(longer);
  await retrySave.click();
  await saved.waitFor();

  const other = await context.newPage();
  const native = await context.browser().newContext({
    javaScriptEnabled: false, ignoreHTTPSErrors: true, storageState: await context.storageState()
  });
  const device = await native.newPage();
  const deviceEditor = device.getByRole('textbox', { name: 'Document Markdown' });
  const submitNative = async target => {
    await Promise.all([target.waitForEvent('load'), target.getByRole('button', { name: 'Save changes', exact: true }).click()]);
  };
  const saveOnDevice = async (...texts) => {
    await device.goto(new URL('/', page.url()).href);
    for (const text of texts) {
      await deviceEditor.fill(text);
      await submitNative(device);
      await device.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
    }
  };
  try {
    await device.goto(page.url());
    assert.equal(await deviceEditor.inputValue(), longer);

    // Another device replaces the stored save, then puts the same text back as its own save.
    await loseReply();
    await editor.fill(stored);
    await save.click();
    await failure.waitFor();
    await saveOnDevice('Another device', stored);
    await editor.fill(longer);
    await retrySave.click();
    await conflictOn(page).waitFor();
    await page.reload();
    await conflictOn(page).waitFor();
    assert.equal(await editor.inputValue(), longer);
    await page.getByRole('link', { name: 'Reopen saved document' }).click();
    await saved.waitFor();
    await scriptsReady(page);
    assert.equal(await editor.inputValue(), stored);

    // The tab can store one copy of a large draft, however many saves fail. A copy it cannot store leaves the last one.
    const large = attempt => `Attempt ${attempt}\n` + ('x'.repeat(89) + '\n').repeat(10_000);
    const attempts = [1, 2, 3, 4, 5, 6].map(large);
    for (const text of [...attempts, '\u0001'.repeat(990_000)]) {
      await page.route(saveRequest, route => route.abort('failed'), { times: 1 });
      await editor.evaluate((element, value) => {
        element.value = value;
        element.dispatchEvent(new Event('input', { bubbles: true }));
      }, text);
      await Promise.all([page.waitForEvent('requestfailed'), page.getByRole('button', { name: /^(Save changes|Retry save)$/ }).click()]);
      await failure.waitFor();
    }
    await page.reload();
    await page.getByRole('alert').filter({ hasText: 'Your previous save was interrupted.' }).waitFor();
    assert.ok(await editor.inputValue() === attempts.at(-1), 'The last draft the tab could store returns');
    await retrySave.click();
    await saved.waitFor();

    // Going back restores typed text, which belongs to the revision it was typed on or to the save it was sent as.
    await loseReply();
    await editor.fill(stored);
    await save.click();
    await failure.waitFor();
    await open('/support/export');
    await page.goBack();
    await saved.waitFor();
    await scriptsReady(page);
    await editor.fill(longer);
    await save.click();
    await saved.waitFor();
    await editor.fill('Typed before leaving');
    await open('/support/export');
    await saveOnDevice('Another device');
    await page.goBack();
    await status.filter({ hasText: /^Unsaved changes$/ }).waitFor();
    await save.click();
    await conflictOn(page).waitFor();
    assert.equal(await editor.inputValue(), 'Typed before leaving');
    await page.getByRole('link', { name: 'Reopen saved document' }).click();
    await saved.waitFor();

    // Links inside the app do not reload the page. Typed text must survive them, still paired with its own revision.
    await scriptsReady(page);
    await editor.fill('Typed before a link');
    for (const name of ['Help and FAQs', 'Export help', 'Report a problem']) {
      await page.getByRole('link', { name }).click();
      await editor.waitFor({ state: 'detached' });
      await page.goBack();
      await status.filter({ hasText: /^Unsaved changes$/ }).waitFor();
      assert.equal(await editor.inputValue(), 'Typed before a link');
    }
    await saveOnDevice('Another device again');
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/__data.json'),
      page.getByRole('banner').getByRole('link').click()
    ]);
    await save.click();
    await conflictOn(page).waitFor();
    assert.equal(await editor.inputValue(), 'Typed before a link');
    await page.getByRole('link', { name: 'Reopen saved document' }).click();
    await saved.waitFor();

    // Without scripts, an error page replaces the lost reply and the member goes back.
    const form = await native.newPage();
    for (const texts of [[], ['Another device'], ['Another device', stored]]) {
      await form.goto(page.url());
      const nativeEditor = form.getByRole('textbox', { name: 'Document Markdown' });
      await nativeEditor.fill(stored);
      await form.route(saveRequest, async route => {
        await deliver(route);
        await route.fulfill({ status: 502, body: 'Bad gateway' });
      }, { times: 1 });
      await submitNative(form);
      if (texts.length) await saveOnDevice(...texts);
      await form.goBack();
      assert.equal(await nativeEditor.inputValue(), stored);
      await nativeEditor.fill(longer);
      await submitNative(form);
      if (texts.length) await conflictOn(form).waitFor();
      assert.equal(await nativeEditor.inputValue(), longer);
      await device.goto(page.url());
      assert.equal(await deviceEditor.inputValue(), texts.at(-1) ?? longer);
      await saveOnDevice('Before the next round');
    }

    await open();
    await other.goto(page.url());
    await Promise.all([scriptsReady(page), scriptsReady(other)]);
    await editor.fill(draft + '\n\nConfirmed edit');
    await save.click();
    await status.filter({ hasText: /^Saved$/ }).waitFor();
    await other.getByRole('textbox', { name: 'Document Markdown' }).fill('Preserve this stale draft');
    await other.getByRole('button', { name: 'Save changes', exact: true }).click();
    const conflict = other.getByRole('alert').filter({ hasText: 'A newer revision exists' });
    await conflict.waitFor();
    assert.match(await conflict.textContent(), /Request ID [a-f0-9-]{36}/);
    assert.equal(await other.getByRole('textbox', { name: 'Document Markdown' }).inputValue(), 'Preserve this stale draft');
  } finally {
    await other.close();
    await native.close();
  }
  await open();
  assert.equal(await editor.inputValue(), draft + '\n\nConfirmed edit');

  // A maintenance window or a requested account closure makes the editor read-only for a while. A hosted site has no switch for it.
  const keepDraft = page.getByRole('alert').filter({ hasText: 'Copy your draft to keep your changes.' });
  const interrupted = page.getByRole('alert').filter({ hasText: 'Your previous save was interrupted.' });
  const home = page.getByRole('banner').getByRole('link');
  for (const limit of access ? ['readOnly', 'closing'] : []) {
    const refused = 'Refused by ' + limit;
    await scriptsReady(page);
    await editor.fill(refused);
    access[limit] = true;
    await save.click();
    await keepDraft.waitFor();
    for (const revisit of [() => home.click(), () => page.reload(), () => page.reload()]) {
      await revisit();
      await keepDraft.filter({ hasText: 'You cannot save right now.' }).waitFor();
      assert.equal(await editor.inputValue(), refused);
      assert.equal(await editor.isEditable(), false);
    }
    await audit('Draft kept by ' + limit);
    access[limit] = false;
    await page.reload();
    await interrupted.waitFor();
    assert.equal(await editor.inputValue(), refused);
    await retrySave.click();
    await saved.waitFor();

    // Text that was never sent survives a link inside the app and a reload in the same way.
    const unsent = 'Never sent before ' + limit;
    await scriptsReady(page);
    await editor.fill(unsent);
    access[limit] = true;
    await home.click();
    await keepDraft.waitFor();
    await page.reload();
    await keepDraft.waitFor();
    assert.equal(await editor.inputValue(), unsent);
    access[limit] = false;
    await scriptsReady(page);
    await home.click();
    await status.filter({ hasText: /^Unsaved changes$/ }).waitFor();
    assert.equal(await editor.inputValue(), unsent);
    await save.click();
    await saved.waitFor();
    await page.reload();
    await saved.waitFor();
    assert.equal(await editor.inputValue(), unsent);
  }

  // Another device can delete the document while text is typed here. The text stays for copying, and the page cannot store it.
  const unavailable = page.getByRole('alert').filter({ hasText: 'Save failed. This document is no longer available. Copy your draft' });
  const reopen = page.getByRole('link', { name: 'Reopen saved document' });
  for (const round of access ? ['stay', 'reload', 'reload without a revision'] : []) {
    const orphan = 'Typed after the deletion, ' + round;
    await scriptsReady(page);
    await editor.fill(orphan);
    // Going back can restore the text without its revision.
    if (round.endsWith('revision')) await page.locator('select[name="revision"]').evaluate(select => select.selectedIndex = 0);
    await access.deleteDocument();
    await save.click();
    await unavailable.waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'document');
    await assertFocused(editor);
    for (const revisit of round !== 'stay' ? [() => page.reload(), () => home.click()] : []) {
      await revisit();
      await scriptsReady(page);
      await unavailable.waitFor();
    }
    assert.equal(await editor.inputValue(), orphan);
    assert.equal(await editor.isEditable(), false);
    assert.equal(await exports.count(), 0);
    assert.equal(await page.getByRole('button', { name: /create|save|import|delete/i }).count(), 0);
    await audit('Draft of a deleted document');
    await reopen.click();
    await unavailable.waitFor({ state: 'detached' });
    await scriptsReady(page);
    assert.equal(await editor.inputValue(), '');
    await editor.fill(orphan);
    await create.click();
    await saved.waitFor();
    await page.reload();
    await saved.waitFor();
    assert.equal(await editor.inputValue(), orphan);
  }
});
