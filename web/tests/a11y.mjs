import assert from 'node:assert/strict';
import { assertFocused, downloadWithKeyboard, runEditorAudit, tabTo } from './a11y-site.mjs';

await runEditorAudit(async ({ page, context, open, audit, holdNextSave }) => {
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
  // The server stores this save, its reply is lost, and the member keeps writing.
  await page.route(saveRequest, async route => {
    await deliver(route);
    await route.abort('failed');
  }, { times: 1 });
  const stored = draft + '\n\nStored without a reply';
  await editor.fill(stored);
  await save.click();
  await failure.waitFor();
  await editor.fill(stored + '\n\nWritten before the retry');
  await page.getByRole('button', { name: 'Retry save', exact: true }).click();
  await status.filter({ hasText: /^Saved$/ }).waitFor();

  const other = await context.newPage();
  try {
    await other.goto(page.url());
    await other.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
    assert.equal(await other.getByRole('textbox', { name: 'Document Markdown' }).inputValue(), stored + '\n\nWritten before the retry');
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
  }
  await open();
  assert.equal(await editor.inputValue(), draft + '\n\nConfirmed edit');
});
