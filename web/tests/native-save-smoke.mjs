import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const [origin, issuer, sha] = process.argv.slice(2);
const lane = origin?.match(/^https:\/\/(ts-riaklo-docs[a-z\d]*)-web(\.[a-z\d-]+\.workers\.dev)$/);
assert.ok(lane, 'Expected a Docs workers.dev test site');
assert.equal(issuer, `https://${lane[1]}-issuer${lane[2]}`);
assert.match(sha, /^[a-f\d]{40}$/);
const session = readFileSync(0, 'utf8').trim();
assert.match(session, /^[a-zA-Z0-9_-]{43}$/);
const hash = (body) => createHash('sha256').update(body).digest('hex');
const editor = (page) => page.getByRole('textbox', { name: 'Document Markdown' });
const alert = (page) => page.getByRole('alert');
const editorForm = (page) => page.getByRole('form', { name: 'Your document' });
const savePath = (page) => editorForm(page).getAttribute('action');

async function submit(page, path, label, expected) {
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.url() === origin + path && response.request().method() === 'POST'),
    page.getByRole('button', { name: label, exact: true }).click()
  ]);
  const id = await response.headerValue('x-request-id');
  assert.equal(response.status(), expected, `Unexpected form response, request ID ${id}`);
  assert.equal(await response.request().headerValue('origin'), origin);
  return id;
}

async function check(browser, javaScriptEnabled) {
  const context = await browser.newContext({ javaScriptEnabled });
  await context.addCookies([{ name: '__Host-session', value: session,
    url: issuer, secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const first = await context.newPage();
  assert.equal((await first.goto(origin)).headers()['x-app-revision'], sha);
  await submit(first, '/auth/start', 'Sign in', 303);
  await editor(first).waitFor();

  const second = await context.newPage();
  await second.goto(origin);
  if (javaScriptEnabled) {
    await first.waitForLoadState('networkidle');
    await second.waitForLoadState('networkidle');
  }
  const button = await first.getByRole('button', { name: 'Create document', exact: true }).count()
    ? 'Create document' : 'Save changes';
  const winningDraft = 'First tab: Café & rain\n';
  const losingDraft = 'Second tab: independent edit\n';
  await editor(first).fill(winningDraft);
  await editor(second).fill(losingDraft);
  const savedStatus = javaScriptEnabled ? 200 : 303;
  await submit(first, await savePath(first), button, savedStatus);
  await first.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
  assert.match(await savePath(first), /^\/\?\/save&document=[a-f\d-]{36}$/);
  assert.notEqual(await editorForm(first).locator('input[name=revision]').inputValue(), await editorForm(second).locator('input[name=revision]').inputValue());
  await first.reload();
  assert.equal(hash(await editor(first).inputValue()), hash(winningDraft));

  const conflictId = await submit(second, await savePath(second), button, 409);
  assert.match(conflictId, /^[a-f\d-]{36}$/);
  await alert(second).filter({ hasText: conflictId }).waitFor();
  assert.match(await alert(second).innerText(), /A newer revision exists/);
  assert.equal(await editor(second).inputValue(), losingDraft);

  await second.getByRole('link', { name: 'Reopen saved document' }).click();
  assert.equal(await editor(second).inputValue(), winningDraft);
  const reconciled = winningDraft + losingDraft;
  await editor(second).fill(reconciled);
  if (javaScriptEnabled) await second.waitForLoadState('networkidle');
  await submit(second, await savePath(second), 'Save changes', savedStatus);
  await second.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
  await first.reload();
  assert.equal(hash(await editor(first).inputValue()), hash(reconciled));
  if (javaScriptEnabled) {
    await first.waitForLoadState('networkidle');
    const interruptedDraft = reconciled + 'After connection loss\n';
    await editor(first).fill(interruptedDraft);
    const isSave = (url) => url.origin === origin && url.search.startsWith('?/save');
    await first.route(isSave, (route) => route.abort('failed'), { times: 1 });
    await first.getByRole('button', { name: 'Save changes', exact: true }).click();
    await alert(first).filter({ hasText: 'Editor request ID' }).waitFor();
    assert.equal(await editor(first).inputValue(), interruptedDraft);
    assert.equal(await first.getByRole('button', { name: 'Retry save', exact: true }).count(), 1);
    await first.reload();
    await alert(first).filter({ hasText: 'previous save was interrupted' }).waitFor();
    assert.equal(await editor(first).inputValue(), interruptedDraft);
    await submit(first, await savePath(first), 'Retry save', 200);
    await first.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
    await first.reload();
    assert.equal(await editor(first).inputValue(), interruptedDraft);
  }
  console.log(JSON.stringify({ origin, sha, javaScriptEnabled, conflictId, confirmedSha256: hash(reconciled), result: 'pass' }));
  await context.close();
}

const browser = await chromium.launch();
try {
  await check(browser, true);
  await check(browser, false);
} finally {
  await browser.close();
}
