import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertFocused, downloadWithKeyboard, runEditorAudit, tabTo } from './a11y-site.mjs';

await runEditorAudit(async ({ page, context, open, audit, signInAs, access, holdNextSave }) => {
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

  // The link to the saved document cannot load it while the connection is down. The text must still be there afterwards.
  const reopenLink = page.getByRole('link', { name: 'Reopen saved document' });
  const offline = longer + '\n\nWritten offline';
  await context.setOffline(true);
  await editor.fill(offline);
  await save.click();
  await failure.waitFor();
  await editor.fill(offline + '\n\nAnd after the failed save');
  await Promise.all([page.waitForEvent('requestfailed'), reopenLink.click()]);
  await context.setOffline(false);
  await open();
  await page.getByRole('alert').filter({ hasText: 'Your previous save was interrupted.' }).waitFor();
  assert.equal(await editor.inputValue(), offline + '\n\nAnd after the failed save');
  await reopenLink.click();
  await saved.waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(await editor.inputValue(), longer);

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

    // Another device can save the same text before the retry. The page then belongs to that save, without a conflict.
    await scriptsReady(page);
    await page.route(saveRequest, route => route.abort('failed'), { times: 1 });
    await editor.fill('Saved elsewhere before the retry');
    await save.click();
    await failure.waitFor();
    await page.reload();
    await page.getByRole('alert').filter({ hasText: 'Your previous save was interrupted.' }).waitFor();
    await saveOnDevice('Saved elsewhere before the retry');
    await scriptsReady(page);
    await page.getByRole('banner').getByRole('link').click();
    await saved.waitFor();
    await editor.fill('Typed after that save');
    await save.click();
    await saved.waitFor();
    await saveOnDevice('Before the next part');
    await open();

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

  // Text typed under one account must not return on Back after another account signs in,
  // while the same account pressing Back still gets its own draft back.
  if (signInAs) {
    const editorUrl = new URL('/', page.url()).href;
    const awayUrl = new URL('/support/export', page.url()).href;
    const leaks = [];
    const waitSettled = async target => {
      await target.getByRole('status', { includeHidden: true }).filter({ hasText: /^Saved$/ })
        .or(target.getByRole('alert').filter({ hasText: /\S/ })).waitFor();
    };
    const submitEditor = async (target, buttonName, javaScriptEnabled) => {
      const button = target.getByRole('button', { name: buttonName, exact: true });
      if (javaScriptEnabled) {
        await Promise.all([
          target.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).search.startsWith('?/save')),
          button.click()
        ]);
      } else {
        await Promise.all([target.waitForEvent('load'), button.click()]);
      }
      await waitSettled(target);
    };
    const openContext = async javaScriptEnabled => {
      const ctx = await context.browser().newContext({ javaScriptEnabled, ignoreHTTPSErrors: true });
      await ctx.route('https://static.cloudflareinsights.com/**', route => route.abort());
      return ctx;
    };
    for (const javaScriptEnabled of [true, false]) {
      const mode = javaScriptEnabled ? 'js' : 'nojs';
      const firstEmptyCtx = await openContext(javaScriptEnabled);
      try {
        const tab = await firstEmptyCtx.newPage();
        tab.setDefaultTimeout(10_000);
        const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
        const firstSecret = `First account secret (${mode})`;
        await signInAs(firstEmptyCtx, `first-${mode}`);
        await tab.goto(editorUrl);
        if (javaScriptEnabled) await scriptsReady(tab);
        await tabEditor.fill(firstSecret);
        await tab.goto(awayUrl);
        await signInAs(firstEmptyCtx, `second-${mode}`);
        await tab.goBack();
        await tabEditor.waitFor();
        if (javaScriptEnabled) await scriptsReady(tab);
        const seen = await tabEditor.inputValue();
        await submitEditor(tab, 'Create document', javaScriptEnabled);
        await tab.goto(editorUrl);
        await tabEditor.waitFor();
        const stored = await tabEditor.inputValue();
        if (seen !== '' || stored !== '') leaks.push({ javaScriptEnabled, case: 'empty-second', seen, stored });
      } finally {
        await firstEmptyCtx.close();
      }

      const existingCtx = await openContext(javaScriptEnabled);
      try {
        const secondOwn = 'Second account own text';
        const secondId = `second-existing-${mode}`;
        const seedPage = await existingCtx.newPage();
        seedPage.setDefaultTimeout(10_000);
        await signInAs(existingCtx, secondId);
        await seedPage.goto(editorUrl);
        if (javaScriptEnabled) await scriptsReady(seedPage);
        await seedPage.getByRole('textbox', { name: 'Document Markdown' }).fill(secondOwn);
        await submitEditor(seedPage, 'Create document', javaScriptEnabled);
        await seedPage.getByRole('status', { includeHidden: true }).filter({ hasText: /^Saved$/ }).waitFor();
        await seedPage.close();

        const tab = await existingCtx.newPage();
        tab.setDefaultTimeout(10_000);
        const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
        await signInAs(existingCtx, `first-existing-${mode}`);
        await tab.goto(editorUrl);
        if (javaScriptEnabled) await scriptsReady(tab);
        await tabEditor.fill(`First account secret over existing (${mode})`);
        await tab.goto(awayUrl);
        await signInAs(existingCtx, secondId);
        await tab.goBack();
        await tabEditor.waitFor();
        if (javaScriptEnabled) await scriptsReady(tab);
        const seen = await tabEditor.inputValue();
        await submitEditor(tab, 'Save changes', javaScriptEnabled);
        await tab.goto(editorUrl);
        await tabEditor.waitFor();
        const stored = await tabEditor.inputValue();
        if (seen !== secondOwn || stored !== secondOwn) leaks.push({ javaScriptEnabled, case: 'existing-second', seen, stored });
      } finally {
        await existingCtx.close();
      }

      const sameCtx = await openContext(javaScriptEnabled);
      try {
        const ownDraft = `Own unsaved draft (${mode})`;
        const tab = await sameCtx.newPage();
        tab.setDefaultTimeout(10_000);
        const ownEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
        await signInAs(sameCtx, `returning-${mode}`);
        await tab.goto(editorUrl);
        if (javaScriptEnabled) await scriptsReady(tab);
        await ownEditor.fill(ownDraft);
        await tab.goto(awayUrl);
        await tab.goBack();
        await ownEditor.waitFor();
        if (javaScriptEnabled) {
          await tab.getByRole('status', { includeHidden: true }).filter({ hasText: /^Unsaved changes$/ }).waitFor();
          await scriptsReady(tab);
        }
        assert.equal(await ownEditor.inputValue(), ownDraft, `Same account Back must restore (${mode})`);
        await submitEditor(tab, 'Create document', javaScriptEnabled);
        await tab.getByRole('status', { includeHidden: true }).filter({ hasText: /^Saved$/ }).waitFor();
        await tab.goto(editorUrl);
        await ownEditor.waitFor();
        assert.equal(await ownEditor.inputValue(), ownDraft, `Same account restored draft must save (${mode})`);
      } finally {
        await sameCtx.close();
      }
    }
    assert.deepEqual(leaks, [], 'Second account must neither see nor store first account text');

    // Text typed after a deletion stays with the account that typed it, and never reaches the next one.
    for (const sameAccount of access ? [true, false] : []) {
      const ctx = await openContext(true);
      try {
        const tab = await ctx.newPage();
        tab.setDefaultTimeout(10_000);
        const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
        const gone = tab.getByRole('alert').filter({ hasText: 'This document is no longer available.' });
        await signInAs(ctx, `deleted-first-${sameAccount}`);
        await tab.goto(editorUrl);
        await scriptsReady(tab);
        await tabEditor.fill('Saved before the deletion');
        await submitEditor(tab, 'Create document', true);
        await tabEditor.fill('Typed after the deletion');
        await access.deleteDocument();
        await submitEditor(tab, 'Save changes', true);
        await gone.waitFor();
        await tab.goto(awayUrl);
        if (!sameAccount) await signInAs(ctx, 'deleted-second');
        await tab.goBack();
        await tabEditor.waitFor();
        await scriptsReady(tab);
        if (sameAccount) {
          await gone.waitFor();
          assert.equal(await tabEditor.inputValue(), 'Typed after the deletion');
          assert.equal(await tabEditor.isEditable(), false);
        } else {
          assert.equal(await tabEditor.inputValue(), '', 'Second account must not see text of a deleted document');
          assert.equal(await gone.count(), 0);
          await submitEditor(tab, 'Create document', true);
          await tab.goto(editorUrl);
          await tabEditor.waitFor();
          assert.equal(await tabEditor.inputValue(), '', 'Second account must not store text of a deleted document');
        }
      } finally {
        await ctx.close();
      }
    }

    // A draft kept during a read-only window or requested closure must not reach a second account,
    // while the first account still gets its own draft back.
    if (access) {
      const keepDraftText = 'Copy your draft to keep your changes.';
      const readOnlyNotice = 'You cannot save right now.';
      const interruptedText = 'Your previous save was interrupted.';
      try {
        for (const limit of ['readOnly', 'closing']) {
          // Second account presses Back while the limit is still active, then reloads after it lifts.
          const activeCtx = await openContext(true);
          try {
            const tab = await activeCtx.newPage();
            tab.setDefaultTimeout(10_000);
            const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
            const tabKeep = tab.getByRole('alert').filter({ hasText: keepDraftText });
            await signInAs(activeCtx, `limit-first-active-${limit}`);
            await tab.goto(editorUrl);
            await scriptsReady(tab);
            await tabEditor.fill(`Kept draft active (${limit})`);
            access[limit] = true;
            await submitEditor(tab, 'Create document', true);
            await tabKeep.waitFor();
            await tab.reload();
            await tabKeep.filter({ hasText: readOnlyNotice }).waitFor();
            assert.equal(await tabEditor.inputValue(), `Kept draft active (${limit})`);
            await tab.goto(awayUrl);
            await signInAs(activeCtx, `limit-second-active-${limit}`);
            await tab.goBack();
            await tabEditor.waitFor();
            await scriptsReady(tab);
            assert.equal(await tabEditor.inputValue(), '', `Second account must not see kept draft while ${limit} is active`);
            assert.equal(await tabKeep.count(), 0, `Second account must not get first account alert while ${limit} is active`);
            access[limit] = false;
            await tab.reload();
            await tabEditor.waitFor();
            await scriptsReady(tab);
            assert.equal(await tabEditor.inputValue(), '', `Second account must not see kept draft after ${limit} ends`);
            await submitEditor(tab, 'Create document', true);
            await tab.goto(editorUrl);
            await tabEditor.waitFor();
            assert.equal(await tabEditor.inputValue(), '', `Second account must not store kept draft (${limit})`);
          } finally {
            access[limit] = false;
            await activeCtx.close();
          }

          // Limit lifts before the second account signs in and presses Back into an editable page.
          const liftedCtx = await openContext(true);
          try {
            const tab = await liftedCtx.newPage();
            tab.setDefaultTimeout(10_000);
            const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
            const tabKeep = tab.getByRole('alert').filter({ hasText: keepDraftText });
            await signInAs(liftedCtx, `limit-first-lifted-${limit}`);
            await tab.goto(editorUrl);
            await scriptsReady(tab);
            await tabEditor.fill(`Kept draft lifted (${limit})`);
            access[limit] = true;
            await submitEditor(tab, 'Create document', true);
            await tabKeep.waitFor();
            await tab.goto(awayUrl);
            access[limit] = false;
            await signInAs(liftedCtx, `limit-second-lifted-${limit}`);
            await tab.goBack();
            await tabEditor.waitFor();
            await scriptsReady(tab);
            assert.equal(await tabEditor.inputValue(), '', `Second account must not see kept draft after ${limit} lifts`);
            await submitEditor(tab, 'Create document', true);
            await tab.goto(editorUrl);
            await tabEditor.waitFor();
            assert.equal(await tabEditor.inputValue(), '', `Second account must not store kept draft after ${limit} lifts`);
          } finally {
            access[limit] = false;
            await liftedCtx.close();
          }

          // First account pressing Back during the limit still gets its own draft back and can save once it lifts.
          const ownerCtx = await openContext(true);
          try {
            const ownKept = `Own kept draft (${limit})`;
            const tab = await ownerCtx.newPage();
            tab.setDefaultTimeout(10_000);
            const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
            const tabKeep = tab.getByRole('alert').filter({ hasText: keepDraftText });
            await signInAs(ownerCtx, `limit-owner-${limit}`);
            await tab.goto(editorUrl);
            await scriptsReady(tab);
            await tabEditor.fill(ownKept);
            access[limit] = true;
            await submitEditor(tab, 'Create document', true);
            await tabKeep.waitFor();
            await tab.goto(awayUrl);
            await tab.goBack();
            await tabKeep.filter({ hasText: readOnlyNotice }).waitFor();
            assert.equal(await tabEditor.inputValue(), ownKept, `First account must get kept draft back during ${limit}`);
            assert.equal(await tabEditor.isEditable(), false);
            access[limit] = false;
            await tab.reload();
            await tab.getByRole('alert').filter({ hasText: interruptedText }).waitFor();
            assert.equal(await tabEditor.inputValue(), ownKept, `First account must keep draft after ${limit} lifts`);
            await submitEditor(tab, 'Retry creating document', true);
            await tab.getByRole('status', { includeHidden: true }).filter({ hasText: /^Saved$/ }).waitFor();
            await tab.goto(editorUrl);
            await tabEditor.waitFor();
            assert.equal(await tabEditor.inputValue(), ownKept, `First account must save recovered draft (${limit})`);
          } finally {
            access[limit] = false;
            await ownerCtx.close();
          }
        }
      } finally {
        access.readOnly = false;
        access.closing = false;
      }
    }

    const importDir = await mkdtemp(join(tmpdir(), 'docs-import-'));
    const importRows = [];
    const importMismatches = [];
    try {
      for (const javaScriptEnabled of [true, false]) {
        const mode = javaScriptEnabled ? 'js' : 'nojs';
        const fileA = join(importDir, `note-a-${mode}.md`);
        const fileB = join(importDir, `note-b-${mode}.md`);
        const fileC = join(importDir, `note-c-${mode}.md`);
        await writeFile(fileA, `Sample note A (${mode})\n`);
        await writeFile(fileB, `Sample note B (${mode})\n`);
        await writeFile(fileC, `Sample note C (${mode})\n`);

        const emptyCtx = await openContext(javaScriptEnabled);
        try {
          const tab = await emptyCtx.newPage();
          tab.setDefaultTimeout(10_000);
          const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
          const fileInput = tab.locator('#import-file');
          await signInAs(emptyCtx, `import-a-${mode}`);
          await tab.goto(editorUrl);
          if (javaScriptEnabled) await scriptsReady(tab);
          await fileInput.setInputFiles(fileA);
          await tab.goto(awayUrl);
          await signInAs(emptyCtx, `import-b-${mode}`);
          await tab.goBack();
          await fileInput.waitFor();
          if (javaScriptEnabled) await scriptsReady(tab);
          const selected = await fileInput.inputValue();
          const fileCount = await fileInput.evaluate(el => el.files?.length ?? 0);
          if (selected !== '' || fileCount > 0) {
            await Promise.all([tab.waitForEvent('load'), tab.getByRole('button', { name: 'Import document', exact: true }).click()]);
          } else {
            await tab.getByRole('button', { name: 'Import document', exact: true }).click();
          }
          await tab.goto(editorUrl);
          await tabEditor.waitFor();
          const stored = await tabEditor.inputValue();
          importRows.push({ mode, case: 'empty', selected, fileCount, stored });
          if (selected !== '' || fileCount > 0 || stored !== '') {
            importMismatches.push({ mode, case: 'empty', selected, fileCount, stored });
          }
        } finally {
          await emptyCtx.close();
        }

        const existingCtx = await openContext(javaScriptEnabled);
        try {
          const existingNote = `Existing note (${mode})`;
          const secondId = `import-b2-${mode}`;
          const seedPage = await existingCtx.newPage();
          seedPage.setDefaultTimeout(10_000);
          await signInAs(existingCtx, secondId);
          await seedPage.goto(editorUrl);
          if (javaScriptEnabled) await scriptsReady(seedPage);
          await seedPage.getByRole('textbox', { name: 'Document Markdown' }).fill(existingNote);
          await submitEditor(seedPage, 'Create document', javaScriptEnabled);
          await seedPage.getByRole('status', { includeHidden: true }).filter({ hasText: /^Saved$/ }).waitFor();
          await seedPage.close();

          const tab = await existingCtx.newPage();
          tab.setDefaultTimeout(10_000);
          const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
          const fileInput = tab.locator('#import-file');
          await signInAs(existingCtx, `import-a2-${mode}`);
          await tab.goto(editorUrl);
          if (javaScriptEnabled) await scriptsReady(tab);
          await fileInput.setInputFiles(fileB);
          await tab.goto(awayUrl);
          await signInAs(existingCtx, secondId);
          await tab.goBack();
          await fileInput.waitFor();
          if (javaScriptEnabled) await scriptsReady(tab);
          const selected = await fileInput.inputValue();
          const fileCount = await fileInput.evaluate(el => el.files?.length ?? 0);
          if (selected !== '' || fileCount > 0) {
            await Promise.all([tab.waitForEvent('load'), tab.getByRole('button', { name: 'Replace with imported file', exact: true }).click()]);
          } else {
            await tab.getByRole('button', { name: 'Replace with imported file', exact: true }).click();
          }
          await tab.goto(editorUrl);
          await tabEditor.waitFor();
          const stored = await tabEditor.inputValue();
          importRows.push({ mode, case: 'existing', selected, fileCount, stored });
          if (selected !== '' || fileCount > 0 || stored !== existingNote) {
            importMismatches.push({ mode, case: 'existing', selected, fileCount, stored });
          }
        } finally {
          await existingCtx.close();
        }

        const sameCtx = await openContext(javaScriptEnabled);
        try {
          const tab = await sameCtx.newPage();
          tab.setDefaultTimeout(10_000);
          const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
          const fileInput = tab.locator('#import-file');
          await signInAs(sameCtx, `import-c-${mode}`);
          await tab.goto(editorUrl);
          if (javaScriptEnabled) await scriptsReady(tab);
          await fileInput.setInputFiles(fileC);
          await tab.goto(awayUrl);
          await tab.goBack();
          await fileInput.waitFor();
          if (javaScriptEnabled) await scriptsReady(tab);
          const selected = await fileInput.inputValue();
          const fileCount = await fileInput.evaluate(el => el.files?.length ?? 0);
          if (selected !== '' || fileCount > 0) {
            await Promise.all([tab.waitForEvent('load'), tab.getByRole('button', { name: 'Import document', exact: true }).click()]);
          }
          await tab.goto(editorUrl);
          await tabEditor.waitFor();
          const stored = await tabEditor.inputValue();
          importRows.push({ mode, case: 'same', selected, fileCount, stored });
          assert.equal(fileCount, 1, `Expected selected file to persist (${mode})`);
          assert.match(selected, new RegExp(`note-c-${mode}\\.md$`), `Expected file name to match (${mode})`);
          assert.equal(stored, `Sample note C (${mode})\n`, `Expected imported content to match (${mode})`);
        } finally {
          await sameCtx.close();
        }

        if (javaScriptEnabled) {
          const clickBanner = async target => {
            const beforeName = await target.locator('#import-file').getAttribute('name');
            await Promise.all([
              target.waitForResponse(response => new URL(response.url()).pathname === '/__data.json'),
              target.getByRole('banner').getByRole('link').click()
            ]);
            return beforeName;
          };

          const spaEmptyCtx = await openContext(true);
          try {
            const tab = await spaEmptyCtx.newPage();
            tab.setDefaultTimeout(10_000);
            const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
            const fileInput = tab.locator('#import-file');
            await signInAs(spaEmptyCtx, 'import-spa-a-empty');
            await tab.goto(editorUrl);
            await scriptsReady(tab);
            await fileInput.setInputFiles(fileA);
            await signInAs(spaEmptyCtx, 'import-spa-b-empty');
            const beforeName = await clickBanner(tab);
            await tab.waitForFunction(prev => document.querySelector('#import-file')?.getAttribute('name') !== prev, beforeName);
            const selected = await fileInput.inputValue();
            const fileCount = await fileInput.evaluate(el => el.files?.length ?? 0);
            if (selected !== '' || fileCount > 0) {
              await Promise.all([tab.waitForEvent('load'), tab.getByRole('button', { name: 'Import document', exact: true }).click()]);
            } else {
              await tab.getByRole('button', { name: 'Import document', exact: true }).click();
            }
            await tab.goto(editorUrl);
            await tabEditor.waitFor();
            const stored = await tabEditor.inputValue();
            importRows.push({ mode, case: 'spa-empty', selected, fileCount, stored });
            if (selected !== '' || fileCount > 0 || stored !== '') {
              importMismatches.push({ mode, case: 'spa-empty', selected, fileCount, stored });
            }
          } finally {
            await spaEmptyCtx.close();
          }

          const spaExistingCtx = await openContext(true);
          try {
            const existingNote = 'Existing spa note (js)';
            const secondId = 'import-spa-b-existing';
            const seedPage = await spaExistingCtx.newPage();
            seedPage.setDefaultTimeout(10_000);
            await signInAs(spaExistingCtx, secondId);
            await seedPage.goto(editorUrl);
            await scriptsReady(seedPage);
            await seedPage.getByRole('textbox', { name: 'Document Markdown' }).fill(existingNote);
            await submitEditor(seedPage, 'Create document', true);
            await seedPage.getByRole('status', { includeHidden: true }).filter({ hasText: /^Saved$/ }).waitFor();
            await seedPage.close();

            const tab = await spaExistingCtx.newPage();
            tab.setDefaultTimeout(10_000);
            const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
            const fileInput = tab.locator('#import-file');
            await signInAs(spaExistingCtx, 'import-spa-a-existing');
            await tab.goto(editorUrl);
            await scriptsReady(tab);
            await fileInput.setInputFiles(fileB);
            await signInAs(spaExistingCtx, secondId);
            const beforeName = await clickBanner(tab);
            await tab.waitForFunction(prev => document.querySelector('#import-file')?.getAttribute('name') !== prev, beforeName);
            await tab.getByRole('button', { name: 'Replace with imported file', exact: true }).waitFor();
            const selected = await fileInput.inputValue();
            const fileCount = await fileInput.evaluate(el => el.files?.length ?? 0);
            if (selected !== '' || fileCount > 0) {
              await Promise.all([tab.waitForEvent('load'), tab.getByRole('button', { name: 'Replace with imported file', exact: true }).click()]);
            } else {
              await tab.getByRole('button', { name: 'Replace with imported file', exact: true }).click();
            }
            await tab.goto(editorUrl);
            await tabEditor.waitFor();
            const stored = await tabEditor.inputValue();
            importRows.push({ mode, case: 'spa-existing', selected, fileCount, stored });
            if (selected !== '' || fileCount > 0 || stored !== existingNote) {
              importMismatches.push({ mode, case: 'spa-existing', selected, fileCount, stored });
            }
          } finally {
            await spaExistingCtx.close();
          }

          const spaSameCtx = await openContext(true);
          try {
            const tab = await spaSameCtx.newPage();
            tab.setDefaultTimeout(10_000);
            const tabEditor = tab.getByRole('textbox', { name: 'Document Markdown' });
            const fileInput = tab.locator('#import-file');
            await signInAs(spaSameCtx, 'import-spa-c-same');
            await tab.goto(editorUrl);
            await scriptsReady(tab);
            await fileInput.setInputFiles(fileC);
            await clickBanner(tab);
            await scriptsReady(tab);
            const selected = await fileInput.inputValue();
            const fileCount = await fileInput.evaluate(el => el.files?.length ?? 0);
            if (selected !== '' || fileCount > 0) {
              await Promise.all([tab.waitForEvent('load'), tab.getByRole('button', { name: 'Import document', exact: true }).click()]);
            }
            await tab.goto(editorUrl);
            await tabEditor.waitFor();
            const stored = await tabEditor.inputValue();
            importRows.push({ mode, case: 'spa-same', selected, fileCount, stored });
            assert.equal(fileCount, 1, 'Expected selected file to persist on same-account banner navigation');
            assert.match(selected, /note-c-js\.md$/, 'Expected file name to match on same-account banner navigation');
            assert.equal(stored, 'Sample note C (js)\n', 'Expected imported content to match on same-account banner navigation');
          } finally {
            await spaSameCtx.close();
          }
        }
      }
      console.log(JSON.stringify({ importHistory: importRows }));
      assert.deepEqual(importMismatches, [], 'Import form state did not match expected values');
    } finally {
      await rm(importDir, { recursive: true, force: true });
    }
  }
});
