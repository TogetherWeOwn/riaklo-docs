import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { canRefresh, draftDeadline, forgetPendingSave, readPendingSave, rememberPendingSave } from '#lib/pending-save.ts';

const draft = { body: 'First edit', revision: 'base', target: 'document', sent: ['first'] };
const retry = { ...draft, body: 'Later edit', sent: ['first', 'retry'] };

beforeEach(t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const items = new Map();
  const storage = {
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
    removeItem: key => items.delete(key)
  };
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage });
  t.after(() => {
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage });
    forgetPendingSave();
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else delete globalThis.sessionStorage;
  });
});

function full() {
  throw new DOMException('Full', 'QuotaExceededError');
}

test('a failed retry and reopen with room in the tab keep the original deadline', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => now);
  Object.defineProperty(performance, 'timeOrigin', { configurable: true, value: 0 });
  const deadline = draftDeadline();
  const original = rememberPendingSave('member', draft, deadline);
  const expires = now + 15 * 60 * 1000;
  const unchanged = { ...retry, body: draft.body };

  now += 60 * 1000;
  const submitted = rememberPendingSave('member', unchanged, deadline);
  assert.notEqual(submitted, original);
  now += 60 * 1000;
  rememberPendingSave('member', unchanged, deadline);

  now = expires - 1;
  const reopened = readPendingSave('member');
  assert.equal(reopened.pending.body, draft.body);
  assert.deepEqual(reopened.pending.sent, unchanged.sent);
  assert.equal(forgetPendingSave(original), undefined);
  now = expires;
  assert.equal(readPendingSave('member'), undefined);
  assert.equal(sessionStorage.getItem('editor-pending-save'), null);
});

test('a retry that starts fitting after a full tab keeps the fallback deadline', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => now);
  Object.defineProperty(performance, 'timeOrigin', { configurable: true, value: 0 });
  const deadline = draftDeadline();
  const original = rememberPendingSave('member', draft, deadline);
  const expires = now + 15 * 60 * 1000;

  now = expires - 2;
  const write = t.mock.method(sessionStorage, 'setItem', full);
  assert.equal(rememberPendingSave('member', retry, deadline), original);
  assert.equal(readPendingSave('member').raw, original);
  write.mock.restore();

  now++;
  const reopened = rememberPendingSave('member', retry, deadline);
  assert.equal(readPendingSave('member').raw, reopened);
  assert.equal(readPendingSave('member').pending.body, retry.body);
  now++;
  assert.equal(readPendingSave('member'), undefined);
  assert.equal(sessionStorage.getItem('editor-pending-save'), null);
});

test('editing back to the submitted text gives that draft a fresh deadline and snapshotId', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => now);
  Object.defineProperty(performance, 'timeOrigin', { configurable: true, value: 0 });
  const original = rememberPendingSave('member', draft, draftDeadline());
  const expires = now + 15 * 60 * 1000;

  now += 60 * 1000;
  rememberPendingSave('member', { ...draft, body: 'New text' }, draftDeadline());
  const replacement = rememberPendingSave('member', draft, draftDeadline());
  assert.equal(forgetPendingSave(original), undefined);
  assert.notEqual(JSON.parse(replacement).snapshotId, JSON.parse(original).snapshotId);
  now = expires;
  assert.equal(readPendingSave('member').raw, replacement);
  assert.equal(readPendingSave('member').pending.body, draft.body);
  now += 60 * 1000;
  assert.equal(readPendingSave('member'), undefined);
});

for (const [label, scope, next] of [
  ['another sign-in', 'other', retry],
  ['an unrelated save', 'member', { ...retry, sent: ['unrelated'] }]
]) {
  test(`${label} gets a fresh deadline`, t => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(performance, 'now', () => now);
    Object.defineProperty(performance, 'timeOrigin', { configurable: true, value: 0 });
    rememberPendingSave('member', draft, draftDeadline());
    const expires = now + 15 * 60 * 1000;

    now += 60 * 1000;
    const replacement = rememberPendingSave(scope, next, draftDeadline());
    now = expires;
    assert.equal(readPendingSave(scope).raw, replacement);
    now += 60 * 1000;
    assert.equal(readPendingSave(scope), undefined);
  });
}

test('a full tab restores the previous attempt until the matching retry is confirmed', () => {
  const previous = rememberPendingSave('member', draft, draftDeadline());
  assert.ok(previous);
  sessionStorage.setItem = full;
  assert.equal(rememberPendingSave('other', retry, draftDeadline()), undefined);
  assert.equal(rememberPendingSave('member', { ...retry, sent: ['different'] }, draftDeadline()), undefined);
  const pending = rememberPendingSave('member', retry, draftDeadline());
  assert.equal(pending, previous);
  assert.equal(readPendingSave('member').pending.body, draft.body);
  assert.equal(forgetPendingSave(pending), true);
  assert.equal(readPendingSave('member'), undefined);
});

test('a save without a stored copy can refresh only without a competing draft', () => {
  assert.equal(canRefresh('document'), true);
  const original = rememberPendingSave('member', draft, draftDeadline());
  assert.equal(canRefresh('other'), true);
  assert.equal(canRefresh('document'), false);
  assert.equal(sessionStorage.getItem('editor-pending-save'), original);
  const blank = rememberPendingSave('member', { ...draft, target: '' }, draftDeadline());
  assert.equal(canRefresh('document'), false);
  assert.equal(canRefresh('other'), false);
  assert.equal(sessionStorage.getItem('editor-pending-save'), blank);
});

test('a late confirmation can reconcile an expired slot', () => {
  const pending = rememberPendingSave('member', draft, draftDeadline());
  forgetPendingSave();
  assert.equal(forgetPendingSave(pending), true);
});

test('a late confirmation cannot discard replacement text with the same save IDs', () => {
  const pending = rememberPendingSave('member', draft, draftDeadline());
  rememberPendingSave('member', { ...draft, body: 'Replacement' }, draftDeadline());
  assert.equal(forgetPendingSave(pending), undefined);
  assert.equal(readPendingSave('member').pending.body, 'Replacement');
});

test('identical text on another revision is not the submitted copy', t => {
  t.mock.method(Date, 'now', () => 1000);
  t.mock.method(performance, 'now', () => 1000);
  Object.defineProperty(performance, 'timeOrigin', { configurable: true, value: 0 });
  const pending = rememberPendingSave('member', draft, draftDeadline());
  rememberPendingSave('member', { ...draft, revision: 'another' }, draftDeadline());
  assert.equal(forgetPendingSave(pending), undefined);
  assert.equal(readPendingSave('member').pending.revision, 'another');
});

test('reading an unusually formatted draft preserves the exact copy until its original deadline', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => now);
  Object.defineProperty(performance, 'timeOrigin', { configurable: true, value: 0 });
  const saved = rememberPendingSave('member', draft, draftDeadline());
  const raw = '{ "10": "extra", "2": true,\n' + saved.slice(1);
  sessionStorage.setItem('editor-pending-save', raw);
  now += 15 * 60 * 1000 - 1;
  const recovered = readPendingSave('member');
  assert.equal(recovered.pending.body, draft.body);
  assert.equal(recovered.raw, raw);
  now++;
  assert.equal(readPendingSave('member'), undefined);
  assert.equal(sessionStorage.getItem('editor-pending-save'), null);
});

test('the exact draft returned by a read can only remove its own stored copy', () => {
  const value = JSON.parse(rememberPendingSave('member', draft, draftDeadline()));
  const raw = JSON.stringify(value, null, 2);
  sessionStorage.setItem('editor-pending-save', raw);
  const recovered = readPendingSave('member');
  const replacement = JSON.stringify(value);
  sessionStorage.setItem('editor-pending-save', replacement);
  assert.equal(forgetPendingSave(recovered.raw), undefined);
  assert.equal(sessionStorage.getItem('editor-pending-save'), replacement);
  assert.equal(forgetPendingSave(readPendingSave('member').raw), true);
  assert.equal(sessionStorage.getItem('editor-pending-save'), null);
});

test('a first save that did not fit can only confirm an empty slot', t => {
  const write = t.mock.method(sessionStorage, 'setItem', full);
  const pending = rememberPendingSave('member', draft, draftDeadline());
  assert.ok(pending);
  assert.equal(forgetPendingSave(pending), true);
  write.mock.restore();
  rememberPendingSave('member', retry, draftDeadline());
  assert.equal(forgetPendingSave(pending), undefined);
  assert.equal(readPendingSave('member').pending.body, retry.body);
});

test('disabled storage neither blocks saving nor reports a confirmed removal', () => {
  const pending = rememberPendingSave('member', draft, draftDeadline());
  Object.defineProperty(globalThis, 'sessionStorage', {
    get() { throw new DOMException('Disabled', 'SecurityError'); }
  });
  assert.equal(rememberPendingSave('member', retry, draftDeadline()), undefined);
  assert.equal(canRefresh('document'), false);
  assert.equal(readPendingSave('member'), undefined);
  assert.equal(forgetPendingSave(pending), undefined);
});
