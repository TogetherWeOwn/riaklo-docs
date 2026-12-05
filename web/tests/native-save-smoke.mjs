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
const editor = (page) => page.getByRole('textbox', { name: 'Document text' });
const alert = (page) => page.getByRole('alert');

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

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ javaScriptEnabled: false });
  await context.addCookies([{ name: '__Host-session', value: session,
    url: issuer, secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const first = await context.newPage();
  assert.equal((await first.goto(origin)).headers()['x-app-revision'], sha);
  await submit(first, '/auth/start', 'Sign in', 303);
  await editor(first).waitFor();

  const second = await context.newPage();
  await second.goto(origin);
  const button = await first.getByRole('button', { name: 'Create document', exact: true }).count()
    ? 'Create document' : 'Save changes';
  const winningDraft = 'First tab: Café & rain\n';
  const losingDraft = 'Second tab: independent edit\n';
  await editor(first).fill(winningDraft);
  await editor(second).fill(losingDraft);
  await submit(first, '/?/save', button, 303);
  await first.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
  await first.reload();
  assert.equal(hash(await editor(first).inputValue()), hash(winningDraft));

  const conflictId = await submit(second, '/?/save', button, 409);
  assert.match(conflictId, /^[a-f\d-]{36}$/);
  await alert(second).filter({ hasText: conflictId }).waitFor();
  assert.match(await alert(second).innerText(), /A newer revision exists/);
  assert.equal(await editor(second).inputValue(), losingDraft);

  await second.getByRole('link', { name: 'Reopen saved document' }).click();
  assert.equal(await editor(second).inputValue(), winningDraft);
  const reconciled = winningDraft + losingDraft;
  await editor(second).fill(reconciled);
  await submit(second, '/?/save', 'Save changes', 303);
  await second.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
  await first.reload();
  assert.equal(hash(await editor(first).inputValue()), hash(reconciled));
  console.log(JSON.stringify({ origin, sha, conflictId, confirmedSha256: hash(reconciled), result: 'pass' }));
} finally {
  await browser.close();
}
