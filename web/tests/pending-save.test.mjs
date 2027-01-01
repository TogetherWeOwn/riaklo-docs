import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { forgetPendingSave, readPendingSave, rememberPendingSave } from '#lib/pending-save.ts';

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
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else delete globalThis.sessionStorage;
  });
});

function full() {
  throw new DOMException('Full', 'QuotaExceededError');
}

test('a full tab restores the previous attempt until the matching retry is confirmed', () => {
  const previous = rememberPendingSave('member', draft);
  assert.ok(previous);
  sessionStorage.setItem = full;
  assert.equal(rememberPendingSave('other', retry), undefined);
  assert.equal(rememberPendingSave('member', { ...retry, sent: ['different'] }), undefined);
  const pending = rememberPendingSave('member', retry);
  assert.equal(pending, previous);
  assert.equal(readPendingSave('member').body, draft.body);
  assert.equal(forgetPendingSave(pending), true);
  assert.equal(readPendingSave('member'), undefined);
});

test('a late confirmation cannot discard replacement text with the same save IDs', () => {
  const pending = rememberPendingSave('member', draft);
  rememberPendingSave('member', { ...draft, body: 'Replacement' });
  assert.equal(forgetPendingSave(pending), undefined);
  assert.equal(readPendingSave('member').body, 'Replacement');
});

test('identical text on another revision is not the submitted copy', t => {
  t.mock.method(Date, 'now', () => 1000);
  const pending = rememberPendingSave('member', draft);
  rememberPendingSave('member', { ...draft, revision: 'another' });
  assert.equal(forgetPendingSave(pending), undefined);
  assert.equal(readPendingSave('member').revision, 'another');
});

test('reading a draft preserves the exact copy until its original deadline', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const pending = rememberPendingSave('member', draft);
  now += 15 * 60 * 1000 - 1;
  assert.equal(JSON.stringify(readPendingSave('member')), pending);
  now++;
  assert.equal(readPendingSave('member'), undefined);
  assert.equal(sessionStorage.getItem('editor-pending-save'), null);
});

test('a first save that did not fit can only confirm an empty slot', t => {
  const write = t.mock.method(sessionStorage, 'setItem', full);
  const pending = rememberPendingSave('member', draft);
  assert.ok(pending);
  assert.equal(forgetPendingSave(pending), true);
  write.mock.restore();
  rememberPendingSave('member', retry);
  assert.equal(forgetPendingSave(pending), undefined);
  assert.equal(readPendingSave('member').body, retry.body);
});

test('disabled storage neither blocks saving nor reports a confirmed removal', () => {
  const pending = rememberPendingSave('member', draft);
  Object.defineProperty(globalThis, 'sessionStorage', {
    get() { throw new DOMException('Disabled', 'SecurityError'); }
  });
  assert.equal(rememberPendingSave('member', retry), undefined);
  assert.equal(readPendingSave('member'), undefined);
  assert.equal(forgetPendingSave(pending), undefined);
});
