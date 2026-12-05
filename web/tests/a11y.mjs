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
  await tabTo(page, editor);
  await page.keyboard.insertText(draft);
  await status.filter({ hasText: /^Unsaved changes$/ }).waitFor();
  await tabTo(page, create);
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

  const other = await context.newPage();
  try {
    await other.goto(page.url());
    await other.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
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
