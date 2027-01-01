import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertFocused, downloadWithKeyboard, tabTo } from './a11y-site.mjs';
import { withEditorSite } from './editor-site.mjs';

const older = 'Older text';
const newer = 'Newer text';
const isSave = url => url.search.startsWith('?/save');

// The switches that these cases need exist only on the local site.
test('the newest draft survives a refused save and a lost reply', { skip: !!process.env.A11Y_URL }, async t => {
  await withEditorSite(async ({ browser, origin, signInAs, access, ignoreHTTPSErrors }) => {
    const storedDraft = site => site.page.evaluate(() => JSON.parse(sessionStorage.getItem('editor-pending-save')));
    let members = 0;
    const scenario = (name, exercise, options) => t.test(name, async () => {
      const context = await browser.newContext({ ignoreHTTPSErrors, ...options });
      await context.route('https://static.cloudflareinsights.com/**', route => route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const member = `draft-${++members}`;
      const button = label => page.getByRole('button', { name: label, exact: true });
      const says = text => page.getByRole('alert').filter({ hasText: text }).waitFor();
      const editor = page.getByRole('textbox', { name: 'Document Markdown' });
      const ready = () => page.waitForLoadState('networkidle');
      const site = {
        context, page, editor, button, says, ready,
        signIn: (name = member) => signInAs(context, name),
        async open() {
          await page.goto(origin);
          await ready();
        },
        async revisit() {
          await Promise.all([
            page.waitForResponse(response => new URL(response.url()).pathname === '/__data.json'),
            page.getByRole('banner').getByRole('link').click()
          ]);
          await page.waitForURL(origin + '/');
          await ready();
        },
        saved: () => page.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor(),
        unsaved: () => page.getByRole('status').filter({ hasText: /^Unsaved changes$/ }).waitFor(),
        async saveElsewhere(text, action = 'Save changes') {
          const device = await browser.newContext({ ignoreHTTPSErrors, javaScriptEnabled: false });
          try {
            await signInAs(device, member);
            const other = await device.newPage();
            await other.goto(origin);
            await other.getByRole('textbox', { name: 'Document Markdown' }).fill(text);
            await other.getByRole('button', { name: action, exact: true }).click();
            await other.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
            assert.equal(await other.getByRole('textbox', { name: 'Document Markdown' }).inputValue(), text);
            const link = other.getByRole('link', { name: 'Export text' });
            const id = new URL(await link.getAttribute('href'), origin).searchParams.get('document');
            return { id, revision: await other.locator('select[name="revision"]').inputValue() };
          } finally {
            await device.close();
          }
        },
        async createDocument() {
          await editor.fill('First version');
          await button('Create document').click();
          await site.saved();
        },
        async holdSuccess() {
          await site.createDocument();
          await editor.fill(older);
          await site.holdThroughHelp('Save changes');
        },
        // Let the Worker finish under the original sign-in, then hold its reply across a link click.
        async holdThroughHelp(action) {
          await page.evaluate(() => {
            const send = window.fetch;
            window.fetch = async (...args) => {
              const response = await send(...args);
              if (new URL(response.url).search.startsWith('?/save')) {
                window.fetch = send;
                window.saveResult = await response.clone().json();
                await new Promise((resolve, reject) => {
                  window.releaseSave = resolve;
                  window.loseSave = () => reject(new TypeError('Failed to fetch'));
                });
              }
              return response;
            };
          });
          await button(action).click();
          await page.waitForFunction(() => window.releaseSave !== undefined);
          const result = await page.evaluate(() => window.saveResult);
          assert.equal(result.type, 'success');
          await page.getByRole('link', { name: 'Help and FAQs' }).click();
          await editor.waitFor({ state: 'detached' });
          return result;
        },
        async releaseSuccess() {
          await page.evaluate(() => window.releaseSave());
          await ready();
        },
        // The next save never arrives, or it arrives and its reply is lost.
        dropSave: () => page.route(isSave, route => route.abort('failed'), { times: 1 }),
        dropReply: () => page.route(isSave, async route => {
          const request = route.request();
          await page.evaluate(([url, body]) => fetch(url, { method: 'POST', body: new URLSearchParams(body) }).then(reply => reply.text()),
            [request.url(), request.postData()]);
          await route.abort('failed');
        }, { times: 1 }),
        // A click before the page scripts are ready submits the form like this.
        async submitNative() {
          await Promise.all([page.waitForEvent('load'), page.locator('form[action^="/?/save"]').evaluate(form => form.submit())]);
          await ready();
        },
        // Going back can restore typed text without its revision.
        clearRevision: () => page.locator('select[name="revision"]').evaluate(select => { select.selectedIndex = 0; }),
        async copyOnly(text) {
          await says('This document is no longer available. Copy your draft to keep your changes.');
          assert.equal(await editor.inputValue(), text);
          assert.equal(await editor.isEditable(), false);
          assert.equal(await page.getByRole('button', { name: /create|save|import|delete/i }).count(), 0);
          assert.equal(await page.getByRole('navigation', { name: 'Export saved document' }).count(), 0);
          assert.equal(await access.countDocuments(), 0, 'Nothing is stored without intent');
        },
        async hiddenFromNextMember() {
          await signInAs(context, member + '-next');
          for (const visit of [site.revisit, site.open, () => page.reload().then(ready)]) {
            await visit();
            await button('Create document').waitFor();
            assert.equal(await editor.inputValue(), '', 'The next member sees no text');
            const held = await page.evaluate(() => document.body.innerText + JSON.stringify({ ...sessionStorage }));
            assert.ok(!held.includes(newer) && !held.includes(older), 'The tab holds no text of the first member');
          }
          assert.equal(await access.countDocuments(), 0);
        },
        // A link inside the app keeps the page scripts running, and the editor opens a second time.
        async throughHelpAndBack() {
          await page.getByRole('link', { name: 'Help and FAQs' }).click();
          await editor.waitFor({ state: 'detached' });
          await page.goBack();
          await editor.waitFor();
          await ready();
        }
      };
      try {
        await access.deleteDocument();
        await site.signIn();
        await site.open();
        await exercise(site);
      } finally {
        for (const limit of ['readOnly', 'documentsOff', 'siteOff', 'closing', 'failGet']) access[limit] = false;
        await context.close();
      }
    });

    for (const failed of [false, true, 'deleted']) {
      await scenario(`typing before the editor scripts arrive survives hydration (interrupted save: ${failed})`, async site => {
        await site.createDocument();
        if (failed) {
          if (failed === 'deleted') await access.deleteDocument();
          else await site.dropSave();
          await site.editor.fill(older);
          await site.button('Save changes').click();
          if (failed === 'deleted') await site.copyOnly(older);
          else await site.says('The save could not be confirmed.');
        }
        const release = Promise.withResolvers();
        await site.page.route('**/_app/**/*.js', async route => {
          await release.promise;
          await route.continue();
        });
        try {
          await site.page.reload({ waitUntil: 'commit' });
          await site.editor.fill(newer);
        } finally {
          release.resolve();
        }
        await site.ready();
        assert.equal(await site.editor.inputValue(), newer);
        if (failed === 'deleted') {
          await site.copyOnly(newer);
          assert.equal((await storedDraft(site)).body, older);
          await site.throughHelpAndBack();
          await site.copyOnly(older);
          return;
        }
        if (failed) assert.equal((await storedDraft(site)).body, newer);
        else await site.unsaved();
        await site.button(failed ? 'Retry save' : 'Save changes').click();
        await site.saved();
        await site.open();
        assert.equal(await site.editor.inputValue(), newer);
      });
    }

    for (const revision of ['its revision', 'a blank revision']) {
      await scenario(`a native save refused after a deletion, with ${revision}`, async site => {
        await site.createDocument();
        await site.dropSave();
        await site.editor.fill(older);
        await site.button('Save changes').click();
        await site.says('The save could not be confirmed.');
        await site.editor.fill(newer);
        if (revision === 'a blank revision') await site.clearRevision();
        await access.deleteDocument();
        await site.submitNative();
        await site.copyOnly(newer);
        for (const visit of [site.throughHelpAndBack, () => site.page.reload().then(site.ready), site.revisit, site.open]) {
          await visit();
          await site.copyOnly(newer);
        }
        await site.hiddenFromNextMember();
      });

      await scenario(`a refusal that never arrives, with ${revision}`, async site => {
        await site.createDocument();
        await site.editor.fill(older);
        if (revision === 'a blank revision') await site.clearRevision();
        await access.deleteDocument();
        await site.dropReply();
        await site.button('Save changes').click();
        await site.says('The save could not be confirmed.');
        await site.editor.fill(newer);
        for (const visit of [() => site.page.reload().then(site.ready), site.revisit, site.open]) {
          await visit();
          await site.copyOnly(newer);
        }
        await site.hiddenFromNextMember();
      });
    }

    for (const lost of ['dropSave', 'dropReply']) {
      await scenario(`a first save with a lost reply can be retried (${lost})`, async site => {
        await site.editor.fill(older);
        await site[lost]();
        await site.button('Create document').click();
        await site.says('The save could not be confirmed.');
        await site.editor.fill(newer);
        await site.page.reload();
        await site.says('Your previous save was interrupted.');
        assert.equal(await site.editor.inputValue(), newer);
        await site.button(lost === 'dropSave' ? 'Retry creating document' : 'Retry save').click();
        await site.saved();
        await site.open();
        assert.equal(await site.editor.inputValue(), newer);
        assert.equal(await access.countDocuments(), 1);
      });
    }

    // A reload can show that the save arrived after all. What the member types next was never sent, so it is an ordinary edit.
    for (const lost of ['reply to a first save', 'reply to a later save', 'save, then undone']) {
      for (const [elsewhere, expected] of [['nothing', older], ['an edit', 'Other device'], ['a deletion', '']]) {
        await scenario(`typing after a reload settled a lost ${lost}, with ${elsewhere} elsewhere`, async site => {
          if (!lost.includes('first')) await site.createDocument();
          await site.editor.fill(older);
          if (lost.includes('undone')) {
            await site.button('Save changes').click();
            await site.saved();
            await site.editor.fill('Undone');
            await site.dropSave();
          } else await site.dropReply();
          await site.button(lost.includes('first') ? 'Create document' : 'Save changes').click();
          await site.says('The save could not be confirmed.');
          if (lost.includes('undone')) await site.editor.fill(older);
          await site.page.reload();
          await site.saved();
          await site.ready();
          await site.editor.fill(newer);
          await site.unsaved();
          if (elsewhere === 'an edit') await site.saveElsewhere(expected);
          if (elsewhere === 'a deletion') await access.deleteDocument();
          await site.page.reload();
          await site.ready();
          assert.equal(await site.editor.inputValue(), expected);
          assert.equal((await site.page.getByRole('alert').textContent()).trim(), '');
          await site.editor.fill(newer);
          await site.button(expected ? 'Save changes' : 'Create document').click();
          await site.saved();
          await site.open();
          assert.equal(await site.editor.inputValue(), newer);
        });
      }
    }

    await scenario('a late successful save refreshes a read-only editor', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      const put = Promise.withResolvers();
      const release = Promise.withResolvers();
      access.beforePut = () => {
        put.resolve();
        return release.promise;
      };
      try {
        await site.button('Save changes').click();
        await put.promise;
        await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
        await site.editor.waitFor({ state: 'detached' });
        access.readOnly = true;
        await site.page.goBack();
        await site.editor.waitFor();
        await site.ready();
        release.resolve();
        await site.saved();
        assert.equal(await site.editor.inputValue(), older);
      } finally {
        release.resolve();
        access.beforePut = undefined;
      }
    });

    for (const first of ['available', 'dropSave', 'dropReply']) {
      const full = first !== 'available';
      await scenario(`late confirmation after repeated read-only navigation with ${first}`, async site => {
        if (full) await retryWithFullStorage(site, first);
        else {
          await site.createDocument();
          await site.editor.fill(newer);
        }
        const put = Promise.withResolvers();
        const release = Promise.withResolvers();
        access.beforePut = () => {
          put.resolve();
          return release.promise;
        };
        try {
          await site.button(full ? 'Retry save' : 'Save changes').click();
          await put.promise;
          access.readOnly = true;
          await site.throughHelpAndBack();
          await site.throughHelpAndBack();
          if (first === 'dropReply') await site.saved();
          else await site.says('You cannot save right now.');
          release.resolve();
          await site.page.waitForFunction(body => document.querySelector('textarea')?.value === body, newer);
          await site.saved();
          assert.equal(await site.editor.inputValue(), newer);
        } finally {
          release.resolve();
          access.beforePut = undefined;
        }
      });
    }

    async function interruptSave(site, loss = 'dropSave') {
      await site.createDocument();
      await site.page.clock.install();
      await site.editor.fill(older);
      await site[loss]();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      const pending = await storedDraft(site);
      assert.equal(pending.body, older);
      return pending.expires;
    }

    async function visitHelp(site) {
      await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
      await site.editor.waitFor({ state: 'detached' });
    }

    for (const late of [false, true]) {
      await scenario(`a native retry refused ${late ? 'after' : 'before'} the original deadline`, async site => {
        const expires = await interruptSave(site);
        const { page } = site;
        await page.clock.fastForward(10 * 60 * 1000);
        await site.dropSave();
        await site.button('Retry save').click();
        await site.says('The save could not be confirmed.');
        const retry = await storedDraft(site);
        assert.equal(retry.expires, expires);
        access.documentsOff = true;
        if (late) {
          // Wait for the old page's timer before letting the native POST finish.
          const now = await page.evaluate(() => Date.now());
          await page.clock.fastForward(expires - now - 2000);
          assert.ok(await storedDraft(site));
          const expired = page.waitForFunction(() => sessionStorage.getItem('editor-pending-save') === null);
          await page.route(isSave, async route => {
            await expired;
            await route.continue();
          }, { times: 1 });
        }
        const [response] = await Promise.all([
          page.waitForResponse(r => r.request().isNavigationRequest() && isSave(new URL(r.url()))),
          site.submitNative()
        ]);
        assert.equal(response.status(), 503);
        await site.says('Save could not be confirmed.');
        assert.equal(await site.editor.inputValue(), older);
        if (!late) {
          await page.clock.fastForward(4 * 60 * 1000);
          const entry = await storedDraft(site);
          assert.equal(entry.body, older);
          assert.equal(entry.expires, expires);
          assert.ok(entry.end <= retry.end);
          await page.clock.fastForward(60_000);
        }
        assert.equal(await storedDraft(site), null);
        await site.editor.press('End');
        await page.keyboard.type(' again');
        assert.equal((await storedDraft(site)).body, older + ' again');
      });
    }

    await scenario('a late refusal cannot put back a removed save', async site => {
      await interruptSave(site);
      access.documentsOff = true;
      const { page } = site;
      await page.route(isSave, async route => {
        await page.evaluate(() => sessionStorage.removeItem('editor-pending-save'));
        await route.continue();
      }, { times: 1 });
      await site.button('Retry save').click();
      await site.says('Save could not be confirmed.');
      await site.ready();
      assert.equal(await site.editor.inputValue(), older);
      assert.equal(await storedDraft(site), null);
    });

    await scenario('typing while Help loads returns the exact edit on Back', async site => {
      const { page, editor } = site;
      await site.createDocument();
      await editor.press('End');
      await page.keyboard.type(' before');
      const release = Promise.withResolvers();
      const modules = '**/_app/immutable/nodes/*.js';
      await page.route(modules, async route => {
        await release.promise;
        await route.continue();
      });
      try {
        await Promise.all([
          page.waitForRequest(modules),
          page.getByRole('link', { name: 'Help and FAQs' }).click()
        ]);
        await editor.press('End');
        await page.keyboard.type(' after');
        assert.equal(await editor.inputValue(), 'First version before after');
      } finally {
        release.resolve();
      }
      await editor.waitFor({ state: 'detached' });
      await page.goBack();
      await site.unsaved();
      await site.ready();
      assert.equal(await editor.inputValue(), 'First version before after');
    });

    await scenario('Forward wins while reloaded Help is waiting for the editor', async site => {
      const { page } = site;
      await visitHelp(site);
      await page.reload();
      await site.ready();
      const release = Promise.withResolvers();
      await page.route(origin + '/', async route => {
        await release.promise;
        await route.continue();
      }, { times: 1 });
      const cancelled = page.waitForEvent('requestfailed', r => r.isNavigationRequest() && r.url() === origin + '/');
      try {
        await Promise.all([page.waitForRequest(origin + '/'), page.evaluate(() => history.back())]);
        // Chromium can report the cancelled reload to the Forward waiter.
        await page.goForward({ waitUntil: 'commit' }).catch(error => assert.match(error.message, /ERR_ABORTED/));
        await page.waitForURL(origin + '/support', { waitUntil: 'commit' });
      } finally {
        release.resolve();
      }
      await cancelled;
      await site.ready();
      assert.equal(page.url(), origin + '/support');
      await page.getByRole('heading', { name: 'Help and FAQs' }).waitFor();
    });

    for (const limit of ['documentsOff', 'siteOff']) {
      await scenario(`an outage still expires a pending save (${limit})`, async site => {
        await interruptSave(site);
        await site.page.clock.fastForward(10 * 60 * 1000);
        access[limit] = true;
        const response = await site.page.reload();
        await site.ready();
        assert.equal(response.status(), limit === 'documentsOff' ? 503 : 200);
        assert.equal(await site.editor.count(), 0);
        assert.equal((await storedDraft(site)).body, older);
        await site.page.clock.fastForward(5 * 60 * 1000);
        assert.equal(await storedDraft(site), null);
      });
    }

    const longer = 'Latest edit '.repeat(700);
    async function fillStorage(site) {
      // Leave less than one block free, so Chromium cannot fit the longer replacement.
      const error = await site.page.evaluate(() => {
        const block = 'x'.repeat(8192);
        try {
          for (let i = 0; i < 2048; i++) sessionStorage.setItem('filler' + i, block);
        } catch (error) {
          return error.name;
        }
      });
      assert.equal(error, 'QuotaExceededError');
    }

    async function editAtQuota(site, loss) {
      await interruptSave(site, loss);
      const original = await storedDraft(site);
      await fillStorage(site);
      await site.editor.fill(longer);
      assert.equal(await site.editor.inputValue(), longer);
      assert.deepEqual(await storedDraft(site), original);
      return original;
    }

    const freeSpace = site => site.page.evaluate(() => {
      sessionStorage.removeItem('filler0');
      sessionStorage.removeItem('filler1');
    });
    async function fillExact(page) {
      await page.evaluate(() => {
        let i = 0;
        for (let size = 1024 * 1024; size >= 1; size = Math.floor(size / 2)) {
          const chunk = 'x'.repeat(size);
          while (true) {
            try { sessionStorage.setItem('exact_fill_' + (i++), chunk); } catch { break; }
          }
        }
      });
    }
    const freeExactInit = page => page.addInitScript(() => {
      for (const k of Object.keys(sessionStorage)) {
        if (k.startsWith('exact_fill_')) sessionStorage.removeItem(k);
      }
    });

    for (const withFallback of [true, false]) {
      await scenario(`exact full quota ${withFallback ? 'with fallback' : 'without fallback across native retries'} keeps latest text`, async site => {
        const { page, editor } = site;
        if (withFallback) await interruptSave(site);
        else await site.createDocument();
        await fillExact(page);
        await editor.fill(longer);
        if (!withFallback) {
          await site.dropSave();
          await site.button('Save changes').click();
          await site.says('The save could not be confirmed.');
          assert.equal(await storedDraft(site), null);
        }
        await freeExactInit(page);
        access.documentsOff = true;
        try {
          for (let i = 0; i < (withFallback ? 1 : 3); i++) {
            await site.submitNative();
            await site.ready();
            await site.says('Save could not be confirmed.');
          }
        } finally {
          access.documentsOff = false;
        }
        assert.equal(await editor.inputValue(), longer);
        assert.equal((await storedDraft(site))?.body, longer);
        await site.throughHelpAndBack();
        assert.equal(await editor.inputValue(), longer);
      });
    }

    await scenario('successful native save at full quota removes fallback metadata', async site => {
      const { page, editor } = site;
      await site.createDocument();
      await fillExact(page);
      await editor.fill(longer);
      await site.submitNative();
      await site.ready();
      await site.saved();
      assert.equal(await editor.inputValue(), longer);
      const leftover = await page.evaluate(() => ({
        ls: Object.keys(localStorage).filter(k => k.startsWith('n-')),
        ss: sessionStorage.getItem('native-save')
      }));
      assert.deepEqual(leftover, { ls: [], ss: null });
    });

    await scenario('identical-body native retry at full quota removes fallback metadata', async site => {
      const { page, editor } = site;
      await site.createDocument();
      await editor.fill(longer);
      await site.dropReply();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      await fillExact(page);
      await site.submitNative();
      await site.ready();
      await site.saved();
      assert.equal(await editor.inputValue(), longer);
      const leftover = await page.evaluate(() => ({
        ls: Object.keys(localStorage).filter(k => k.startsWith('n-')),
        ss: sessionStorage.getItem('native-save')
      }));
      assert.deepEqual(leftover, { ls: [], ss: null });
    });

    for (const action of ['remove', 'replace']) {
      await scenario(`delayed incoming 503 hydration respects ${action}`, async site => {
        const { page } = site;
        const release = Promise.withResolvers();
        await interruptSave(site);
        access.documentsOff = true;
        try {
          await page.route('**/_app/**/*.js', async r => { await release.promise; await r.continue(); });
          await site.editor.evaluate(f => f.form.submit());
          await page.waitForFunction(() => document.querySelector('p[role=alert]')?.textContent?.includes('Save could not be confirmed'));
          await page.evaluate(act => {
            const key = 'editor-pending-save';
            if (act === 'remove') sessionStorage.removeItem(key);
            else {
              const d = JSON.parse(sessionStorage.getItem(key));
              sessionStorage.setItem(key, JSON.stringify({ ...d, body: 'Replacement', sent: [crypto.randomUUID()] }));
            }
          }, action);
        } finally {
          release.resolve();
          access.documentsOff = false;
        }
        await site.ready();
        assert.equal((await storedDraft(site))?.body, action === 'remove' ? undefined : 'Replacement');
      });
    }

    for (const via of ['help', 'native503']) {
      await scenario(`restored unsent draft expires after observed expiry and clock rollback (${via})`, async site => {
        const { page } = site;
        await site.createDocument();
        await page.clock.install();
        await site.editor.fill(newer);
        await site.throughHelpAndBack();
        const now = await page.evaluate(() => Date.now());
        await page.clock.setSystemTime(now + 16 * 60 * 1000);
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.clock.setSystemTime(now);
        if (via === 'native503') {
          access.documentsOff = true;
          try {
            await site.submitNative();
            await site.says('Save could not be confirmed.');
          } finally {
            access.documentsOff = false;
          }
        }
        await visitHelp(site);
        assert.equal(await storedDraft(site), null);
      });
    }

    await scenario('typing before hydration over an interrupted draft survives hydration', async site => {
      const { page, editor } = site;
      const release = Promise.withResolvers();
      await interruptSave(site);
      await page.route('**/_app/**/*.js', async r => { await release.promise; await r.continue(); });
      try {
        await page.reload({ waitUntil: 'commit' });
        await editor.fill(newer);
      } finally {
        release.resolve();
      }
      await site.ready();
      assert.equal(await editor.inputValue(), newer);
      assert.equal((await storedDraft(site))?.body, newer);
    });

    await scenario('submitting an unchanged server-rendered form before hydration preserves an interrupted draft when saved is readable', async site => {
      const { page, editor } = site;
      const release = Promise.withResolvers();
      await interruptSave(site);
      await page.route('**/_app/**/*.js', async r => { await release.promise; await r.continue(); });
      try {
        await page.reload({ waitUntil: 'commit' });
        await editor.waitFor();
        access.readOnly = true;
        const loaded = page.waitForEvent('load');
        await editor.evaluate(f => f.form.submit());
        release.resolve();
        await loaded;
      } finally {
        release.resolve();
        access.readOnly = false;
      }
      await site.ready();
      assert.equal((await storedDraft(site))?.body, older);
    });

    await scenario('submitting a changed server-rendered form before hydration keeps the new text on native 503', async site => {
      const { page, editor } = site;
      const release = Promise.withResolvers();
      await interruptSave(site);
      await page.route('**/_app/**/*.js', async r => { await release.promise; await r.continue(); });
      try {
        await page.reload({ waitUntil: 'commit' });
        await editor.fill(newer);
        access.documentsOff = true;
        const loaded = page.waitForEvent('load');
        await editor.evaluate(f => f.form.submit());
        await loaded;
      } finally {
        release.resolve();
        access.documentsOff = false;
      }
      await site.ready();
      assert.equal(await editor.inputValue(), newer);
      assert.equal((await storedDraft(site))?.body, newer);
    });

    for (const [label, status, body, contentType] of [
      ['HTML 200', 200, '<html><body>Oops</body></html>', 'text/html'],
      ['non-JSON 403', 403, 'Forbidden', 'text/plain'],
      ['empty 429', 429, '', 'text/plain'],
      ['unrecognized JSON 502', 502, '{"ok":false}', 'application/json']
    ]) {
      await scenario(`ambiguous ${label} save response stays retryable across Reopen`, async site => {
        const { page, editor } = site;
        await site.createDocument();
        await editor.fill(older);
        await page.route(isSave, route => route.fulfill({ status, body, contentType }), { times: 1 });
        await site.button('Save changes').click();
        await site.says('The save could not be confirmed.');
        await editor.fill(newer);
        await page.getByRole('link', { name: 'Reopen saved document' }).click();
        await site.ready();
        assert.equal(await editor.inputValue(), newer);
        await site.says('Your previous save was interrupted.');
      });
    }

    for (const [status, retryable] of [[403, false], [503, true]]) {
      await scenario(`plain JSON ${status} error displays message, requestId, and Reopen`, async site => {
        const { page, editor } = site;
        await site.createDocument();
        await editor.fill(older);
        const message = `Plain ${status} failure`;
        const requestId = `req-${status}-test`;
        await page.route(isSave, route => route.fulfill({
          status,
          contentType: 'application/json',
          body: JSON.stringify({ message, requestId })
        }), { times: 1 });
        await site.button('Save changes').click();
        await site.says(retryable ? 'The save could not be confirmed. Retry or reopen.' : message);
        await site.says(requestId);
        await page.getByRole('link', { name: 'Reopen saved document' }).waitFor();
        if (retryable) {
          await page.getByRole('link', { name: 'Reopen saved document' }).click();
          await site.ready();
          assert.equal(await editor.inputValue(), older);
          await site.says('Your previous save was interrupted.');
        }
      });
    }

    await scenario('an early save reply refreshes an editor whose old read is still loading', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      const put = Promise.withResolvers();
      const get = Promise.withResolvers();
      const releasePut = Promise.withResolvers();
      const releaseGet = Promise.withResolvers();
      access.beforePut = () => {
        put.resolve();
        return releasePut.promise;
      };
      try {
        await site.button('Save changes').click();
        await put.promise;
        await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
        await site.editor.waitFor({ state: 'detached' });
        access.readOnly = true;
        access.beforeGet = () => {
          get.resolve();
          return releaseGet.promise;
        };
        const opened = site.page.goBack();
        await get.promise;
        releasePut.resolve();
        await site.page.waitForFunction(() => sessionStorage.getItem('editor-pending-save') === null);
        releaseGet.resolve();
        await opened;
        await site.saved();
        assert.equal(await site.editor.inputValue(), older);
      } finally {
        releasePut.resolve();
        releaseGet.resolve();
        access.beforePut = undefined;
        access.beforeGet = undefined;
      }
    });

    for (const [mode, repeat] of [
      ['ordinary', 1],
      ['ordinary', 2],
      ['full', 1],
      ['full', 2],
      ['live other', 1],
      ['expired other', 1]
    ]) {
      for (const settleFirst of [false, true]) {
        await scenario(`a save confirmed during a same-page read-only return refreshes (${mode}, x${repeat}, settled:${settleFirst})`, async site => {
          const { page, editor } = site;
          await site.createDocument();
          if (mode.endsWith('other')) {
            const expired = mode.startsWith('expired');
            await editor.fill(older);
            await site.dropSave();
            await site.button('Save changes').click();
            await site.says('The save could not be confirmed.');
            await page.evaluate(expired => {
              const draft = JSON.parse(sessionStorage.getItem('editor-pending-save'));
              sessionStorage.setItem('editor-pending-save', JSON.stringify({
                ...draft,
                target: 'other-doc',
                revision: 'other-rev',
                sent: [],
                body: 'A',
                expires: Date.now() + (expired ? -60_000 : 60_000)
              }));
            }, expired);
          }
          if (mode !== 'ordinary') await fillStorageTight(site);
          await editor.fill(newer);
          const put = Promise.withResolvers();
          const releasePut = Promise.withResolvers();
          access.beforePut = () => {
            put.resolve();
            return releasePut.promise;
          };
          try {
            const reply = page.waitForResponse(response => isSave(new URL(response.url())));
            await site.button(mode.endsWith('other') ? 'Retry save' : 'Save changes').click();
            await put.promise;
            access.readOnly = true;
            const link = page.getByRole('banner').getByRole('link');
            if (settleFirst) await site.revisit();
            await holdNextRead(page);
            await link.click();
            await page.waitForFunction(() => !!window.releaseRead);
            if (repeat > 1) {
              await holdNextRead(page);
              await link.click();
              await page.waitForTimeout(100);
            }
            access.beforePut = undefined;
            releasePut.resolve();
            assert.equal((await (await reply).json()).type, 'success');
            await page.waitForFunction(body => document.querySelector('textarea')?.value === body, newer);
            await site.saved();
            await page.evaluate(() => window.releaseRead?.());
            await site.ready();
            await page.waitForFunction(body => document.querySelector('textarea')?.value === body, newer);
            await site.saved();
            assert.equal(await editor.inputValue(), newer);
            if (mode === 'live other') assert.equal((await storedDraft(site))?.target, 'other-doc');
          } finally {
            releasePut.resolve();
            await page.evaluate(() => window.releaseRead?.()).catch(() => {});
            access.beforePut = undefined;
          }
        });
      }
    }

    for (const status of [400, 403, 409, 429]) {
      await scenario(`message-only JSON ${status} error preserves edits on Reopen`, async site => {
        const { page, editor } = site;
        await site.createDocument();
        await editor.fill(older);
        await page.route(isSave, route => route.fulfill({
          status,
          contentType: 'application/json',
          body: JSON.stringify({ message: `Plain ${status}` })
        }), { times: 1 });
        await site.button('Save changes').click();
        await site.says('The save could not be confirmed. Retry or reopen.');
        await editor.fill(newer);
        await page.getByRole('link', { name: 'Reopen saved document' }).click();
        await site.ready();
        assert.equal(await editor.inputValue(), newer);
        await site.says('Your previous save was interrupted.');
      });
    }

    await scenario('HTTP 303 redirect from save navigates to the target page', async site => {
      const { page, editor } = site;
      await site.createDocument();
      await editor.fill(older);
      await page.route(isSave, route => route.fulfill({
        status: 303,
        headers: { location: origin + '/help' }
      }), { times: 1 });
      await site.button('Save changes').click();
      await page.waitForURL(origin + '/help');
    });

    await scenario('Create before hydration keeps additional input delivered during a delayed POST', async site => {
      const { page, editor } = site;
      const release = Promise.withResolvers();
      const post = Promise.withResolvers();
      await page.route('**/_app/**/*.js', async r => { await release.promise; await r.continue(); });
      try {
        await page.reload({ waitUntil: 'commit' });
        await editor.fill(older);
        access.documentsOff = true;
        await page.route(isSave, async r => {
          post.resolve();
          await new Promise(res => setTimeout(res, 200));
          await r.continue();
        }, { times: 1 });
        const loaded = page.waitForEvent('load');
        await editor.evaluate(f => f.form.submit());
        await post.promise;
        await editor.evaluate(f => { f.value += ' fresh'; f.dispatchEvent(new Event('input', { bubbles: true })); });
        release.resolve();
        await loaded;
      } finally {
        release.resolve();
        access.documentsOff = false;
      }
      await site.ready();
      assert.equal(await editor.inputValue(), older + ' fresh');
    });
    await scenario('typing while editor scripts load survives hydration', async site => {
      await site.createDocument();
      const release = Promise.withResolvers();
      await site.page.route('**/_app/**/*.js', async route => {
        await release.promise;
        await route.continue();
      });
      try {
        await site.page.reload({ waitUntil: 'commit' });
        await site.editor.fill(newer);
      } finally {
        release.resolve();
      }
      await site.ready();
      assert.equal(await site.editor.inputValue(), newer);
      await site.unsaved();
    });

    for (const change of ['remove', 'replace', 'type', 'type on first save', 'expire', 'expire at quota']) {
      await scenario(`delayed native refusal after ${change}`, async site => {
        const { page, editor } = site;
        const full = change === 'expire at quota';
        if (full) {
          await site.createDocument();
          await fillStorage(site);
          await editor.fill(longer);
          await site.dropSave();
          await site.button('Save changes').click();
          await site.says('The save could not be confirmed.');
          await page.addInitScript(() => {
            sessionStorage.removeItem('filler0');
            sessionStorage.removeItem('filler1');
          });
        } else if (change === 'type on first save') {
          await site.createDocument();
          await editor.fill(older);
        } else await interruptSave(site);
        access.documentsOff = true;
        // Chromium serializes the form synchronously. Change the outgoing
        // document after that snapshot but before it can receive the 503.
        const loaded = page.waitForEvent('load');
        await editor.evaluate((field, change) => {
          field.form.submit();
          const key = 'editor-pending-save';
          if (change === 'remove') sessionStorage.removeItem(key);
          else if (change === 'replace') {
            const draft = JSON.parse(sessionStorage.getItem(key));
            sessionStorage.setItem(key, JSON.stringify({ ...draft, body: 'Replacement', sent: [crypto.randomUUID()] }));
          } else if (change.startsWith('type')) {
            field.value += ' fresh';
            field.dispatchEvent(new Event('input', { bubbles: true }));
          } else {
            const now = Date.now;
            Date.now = () => now() + 16 * 60 * 1000;
            window.dispatchEvent(new Event('focus'));
            Date.now = now;
          }
        }, change);
        await loaded;
        await site.ready();
        await site.says('Save could not be confirmed.');
        access.documentsOff = false;
        const expected = change.startsWith('type') ? older + ' fresh' : change === 'replace' ? 'Replacement' : undefined;
        assert.ok((await storedDraft(site))?.body === expected);
        if (expected) assert.equal(await editor.inputValue(), expected);
        await site.throughHelpAndBack();
        assert.equal(await editor.inputValue(), expected ?? 'First version');
      });
    }

    for (const fallback of [false, true]) {
      await scenario(`clock correction after ${fallback ? 'fallback expiry' : 'unsent typing'}`, async site => {
        const { page } = site;
        if (fallback) {
          await interruptSave(site);
          await page.clock.fastForward(10 * 60 * 1000);
          await fillStorage(site);
          await site.editor.fill(longer);
          await page.clock.fastForward(6 * 60 * 1000);
          assert.equal(await storedDraft(site), null);
        } else {
          await site.createDocument();
          await page.clock.install();
          await site.editor.fill(newer);
        }
        const now = await page.evaluate(() => Date.now());
        await page.clock.setSystemTime(now + 16 * 60 * 1000);
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.clock.setSystemTime(now);
        if (fallback) await freeSpace(site);
        else {
          access.documentsOff = true;
          await site.submitNative();
          await site.says('Save could not be confirmed.');
          access.documentsOff = false;
        }
        await visitHelp(site);
        assert.ok(await storedDraft(site) === null);
      });
    }

    for (const corrected of [true, false]) {
      await scenario(`first write at quota followed by ${corrected ? 'clock correction' : 'native retries'}`, async site => {
        await site.createDocument();
        const { page } = site;
        await page.clock.install();
        await fillStorage(site);
        await site.editor.fill(longer);
        await site.dropSave();
        await site.button('Save changes').click();
        await site.says('The save could not be confirmed.');
        assert.equal(await storedDraft(site), null);
        const now = await page.evaluate(() => Date.now());
        if (corrected) {
          await page.clock.setSystemTime(now + 16 * 60 * 1000);
          await page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await page.clock.setSystemTime(now);
          await freeSpace(site);
        } else {
          await page.addInitScript(() => {
            sessionStorage.removeItem('filler0');
            sessionStorage.removeItem('filler1');
          });
          access.documentsOff = true;
          for (let i = 0; i < 3; i++) {
            await site.submitNative();
            await site.says('Save could not be confirmed.');
          }
          access.documentsOff = false;
          assert.ok((await storedDraft(site))?.expires <= now + 15 * 60 * 1000);
        }
        await site.throughHelpAndBack();
        assert.ok(await site.editor.inputValue() === (corrected ? 'First version' : longer));
      });
    }

    await scenario('first write after an expired edit gets a native refusal', async site => {
      await site.createDocument();
      await site.page.clock.install();
      await site.editor.fill(newer);
      await site.page.clock.fastForward(16 * 60 * 1000);
      access.documentsOff = true;
      await site.submitNative();
      await site.says('Save could not be confirmed.');
      assert.equal(await site.editor.inputValue(), newer);
      assert.equal(await storedDraft(site), null);
    });

    for (const native of [true, false]) {
      await scenario(`quota frees during ${native ? 'a refused native retry' : 'Help navigation'}`, async site => {
        const original = await editAtQuota(site);
        if (native) {
          await site.page.addInitScript(() => {
            sessionStorage.removeItem('filler0');
            sessionStorage.removeItem('filler1');
          });
          access.documentsOff = true;
          await site.submitNative();
          await site.says('Save could not be confirmed.');
          access.documentsOff = false;
          await site.open();
        } else {
          await site.page.route('**/_app/immutable/nodes/*.js', async route => {
            await freeSpace(site);
            await route.continue();
          }, { times: 1 });
          await site.throughHelpAndBack();
        }
        assert.ok(await site.editor.inputValue() === longer, 'The latest edit returns');
        if (native) assert.equal((await storedDraft(site)).expires, original.expires);
      });
    }

    const reopen = site => site.page.getByRole('link', { name: 'Reopen saved document' }).click();
    for (const loss of ['dropSave', 'dropReply']) {
      for (const [link, navigate] of [['Help', site => site.throughHelpAndBack()], ['Reopen', reopen]]) {
        await scenario(`a longer edit survives ${link} after quota frees up (${loss})`, async site => {
          const original = await editAtQuota(site, loss);
          const [latestExpiry, latestEnd] = await site.page.evaluate(() =>
            [Date.now(), performance.timeOrigin + performance.now()].map(now => now + 15 * 60 * 1000));
          await freeSpace(site);
          await site.page.clock.fastForward(10 * 60 * 1000);
          await navigate(site);
          await site.ready();
          assert.ok(await site.editor.inputValue() === longer, 'The latest edit returns');
          const retry = await storedDraft(site);
          assert.ok(retry.expires >= original.expires && retry.expires <= latestExpiry);
          assert.ok(retry.end >= original.end && retry.end <= latestEnd);
          assert.notEqual(retry.snapshotId, original.snapshotId);
          assert.deepEqual(retry, { ...original, body: longer, expires: retry.expires, end: retry.end, snapshotId: retry.snapshotId });
          await site.throughHelpAndBack();
          assert.deepEqual(await storedDraft(site), retry);
          await site.says('Your previous save was interrupted.');
          if (loss === 'dropReply') await reopen(site);
          else {
            await visitHelp(site);
            await site.page.clock.fastForward(6 * 60 * 1000);
            assert.equal(await storedDraft(site), null);
            await site.page.goBack();
          }
          await site.ready();
          assert.equal(await site.editor.inputValue(), loss === 'dropReply' ? older : 'First version');
          assert.equal(await storedDraft(site), null);
        });
      }
    }

    for (const [label, saved] of [['Create document', ''], ['Save changes', 'First version']]) {
      for (const storage of ['available', 'full', 'full before any save']) {
        await scenario(`${label} supersedes a pre-upgrade draft (storage ${storage})`, async site => {
          const full = storage !== 'available';
          if (saved) await site.createDocument();
          await site.editor.fill(older);
          if (storage === 'full before any save') {
            await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
            await site.editor.waitFor({ state: 'detached' });
          } else {
            await site.dropSave();
            await site.button(label).click();
            await site.says('The save could not be confirmed.');
          }
          await site.page.evaluate(() => {
            const key = 'editor-pending-save';
            const draft = JSON.parse(sessionStorage.getItem(key));
            delete draft.snapshotId;
            sessionStorage.setItem(key, JSON.stringify(draft));
          });

          const scripts = '**/_app/**/*.js';
          await site.page.route(scripts, route => route.abort());
          await site.open();
          assert.equal(await site.editor.inputValue(), saved);
          if (full) {
            await site.page.evaluate(() => {
              // Fill the last partial block too, so adding a snapshot ID cannot fit.
              for (let size = 1024 * 1024; size; size >>= 1) {
                const block = 'x'.repeat(size);
                try {
                  for (let i = 0; i < 16; i++) sessionStorage.setItem('filler-' + size + '-' + i, block);
                } catch (error) {
                  if (error.name !== 'QuotaExceededError') throw error;
                }
              }
            });
          }
          await site.editor.fill(newer);
          if (full) {
            // A request without a confirmation must leave the original copy available for retry.
            const stored = () => site.page.evaluate(() => sessionStorage.getItem('editor-pending-save'));
            const original = await stored();
            await site.page.route(isSave, route => route.fulfill({ status: 204 }), { times: 1 });
            const [unconfirmed] = await Promise.all([
              site.page.waitForResponse(response => isSave(new URL(response.url()))),
              site.editor.evaluate(editor => editor.form.submit())
            ]);
            assert.equal(unconfirmed.status(), 204);
            assert.equal(await stored(), original);
          }
          await site.page.unroute(scripts);
          const [response] = await Promise.all([
            site.page.waitForResponse(response => response.request().method() === 'POST' && isSave(new URL(response.url()))),
            site.submitNative()
          ]);
          assert.equal(response.status(), 303);
          assert.ok(new URL(response.headers().location, origin).searchParams.has('saved'));
          assert.equal(await site.editor.inputValue(), newer);
          await site.saved();
          assert.equal(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')), null);
          await site.page.reload();
          await site.ready();
          assert.equal(await site.editor.inputValue(), newer);
        });
      }
    }

    await scenario('Help keeps the last fitting attempt while quota stays full', async site => {
      const original = await editAtQuota(site);
      await site.throughHelpAndBack();
      assert.equal(await site.editor.inputValue(), older);
      assert.deepEqual(await storedDraft(site), original);
    });

    for (const outcome of ['interrupted', 'still full', 'confirmed']) {
      await scenario(`Help during a retry at quota (${outcome})`, async site => {
        const original = await editAtQuota(site);
        const latestExpiry = await site.page.evaluate(() => Date.now() + 15 * 60 * 1000);
        await site.page.clock.fastForward(10 * 60 * 1000);
        const release = Promise.withResolvers();
        await site.page.route(isSave, async route => {
          await release.promise;
          if (outcome === 'confirmed') await route.continue();
          else await route.abort('failed');
        }, { times: 1 });
        const request = site.page.waitForRequest(request => isSave(new URL(request.url())));
        await site.button('Retry save').click();
        const retry = await request;
        assert.deepEqual(await storedDraft(site), original);
        if (outcome !== 'still full') await freeSpace(site);
        await visitHelp(site);
        if (outcome === 'confirmed') {
          release.resolve();
          const reply = await retry.response();
          assert.equal((await reply.json()).type, 'success');
          await site.page.waitForFunction(() => !sessionStorage.getItem('editor-pending-save'));
          await site.page.goBack();
          await site.saved();
          assert.ok(await site.editor.inputValue() === longer);
        } else {
          const failed = site.page.waitForEvent('requestfailed', request => request === retry);
          release.resolve();
          await failed;
          await site.page.goBack();
          await site.says('Your previous save was interrupted.');
          const retained = await storedDraft(site);
          assert.equal(await site.editor.inputValue(), retained.body);
          if (outcome === 'still full') return assert.deepEqual(retained, original);
          assert.ok(retained.body === longer, `Expected the latest edit, got "${retained.body.slice(0, 20)}"`);
          assert.ok(retained.expires <= latestExpiry);
          assert.ok(retained.sent.includes(original.sent.at(-1)));
          assert.ok(retained.sent.length > original.sent.length);
        }
      });
    }

    for (const [where, missing] of [['editor', 'end'], ['Help', 'end'], ['Help', 'expires']]) {
      await scenario(`a legacy draft without ${missing} on ${where} after a clock rollback`, async site => {
        await interruptSave(site);
        if (where === 'Help') await visitHelp(site);
        await site.page.clock.fastForward(10 * 60 * 1000);
        const now = await site.page.evaluate(field => {
          const key = 'editor-pending-save';
          const draft = JSON.parse(sessionStorage.getItem(key));
          delete draft[field];
          sessionStorage.setItem(key, JSON.stringify(draft));
          return Date.now();
        }, missing);
        await site.page.clock.setSystemTime(now - 10 * 60 * 1000);
        await site.page.reload();
        await site.ready();
        if (missing === 'expires') return assert.equal(await storedDraft(site), null);
        await site.page.clock.fastForward(4 * 60 * 1000);
        assert.equal((await storedDraft(site)).body, older);
        await site.page.clock.fastForward(2 * 60 * 1000);
        assert.equal(await storedDraft(site), null);
      });
    }

    await scenario('Back after reloading Help renders the editor even after expiry', async site => {
      await interruptSave(site);
      await visitHelp(site);
      await site.page.reload();
      await site.ready();
      await site.page.clock.fastForward(16 * 60 * 1000);
      assert.equal(await storedDraft(site), null);
      await site.page.goBack();
      await site.page.waitForURL(origin + '/');
      await site.page.getByRole('heading', { name: 'Your document' }).waitFor();
      await site.ready();
      assert.equal(await site.editor.inputValue(), 'First version');
    });

    await scenario('time since the last edit before Help counts toward unsent draft expiry', async site => {
      await site.createDocument();
      await site.page.clock.install();
      await site.editor.fill(newer);
      await site.page.clock.fastForward(14 * 60 * 1000);
      await visitHelp(site);
      assert.equal((await storedDraft(site)).body, newer);
      await site.page.clock.fastForward(2 * 60 * 1000);
      await site.page.goBack();
      await site.editor.waitFor();
      assert.equal(await site.editor.inputValue(), 'First version');
    });

    await scenario('an editor reload after Retry uses space freed since the failed write', async site => {
      const original = await editAtQuota(site);
      const latestExpiry = await site.page.evaluate(() => Date.now() + 15 * 60 * 1000);
      await site.page.clock.fastForward(10 * 60 * 1000);
      await site.dropSave();
      await site.button('Retry save').click();
      await site.says('The save could not be confirmed.');
      assert.deepEqual(await storedDraft(site), original);
      await freeSpace(site);
      await site.page.reload();
      await site.ready();
      await site.says('Your previous save was interrupted.');
      assert.ok(await site.editor.inputValue() === longer, 'The latest edit returns');
      const retry = await storedDraft(site);
      assert.ok(retry.sent.length > original.sent.length);
      assert.ok(retry.expires <= latestExpiry);
      await site.page.clock.fastForward(6 * 60 * 1000);
      assert.equal(await storedDraft(site), null);
    });

    await scenario('a failed write cannot replace a different edit on reload', async site => {
      const original = await editAtQuota(site);
      await freeSpace(site);
      const replacement = { ...original, body: newer };
      await site.page.evaluate(draft => sessionStorage.setItem('editor-pending-save', JSON.stringify(draft)), replacement);
      await site.page.reload();
      await site.ready();
      assert.equal(await site.editor.inputValue(), newer);
      assert.deepEqual(await storedDraft(site), replacement);
    });

    await scenario('a remounted editor expires only its own latest edit', async site => {
      await interruptSave(site);
      await site.page.clock.fastForward(10 * 60 * 1000);
      await site.throughHelpAndBack();
      await site.editor.fill(newer);
      const replacement = await storedDraft(site);
      await site.page.clock.fastForward(6 * 60 * 1000);
      assert.deepEqual(await storedDraft(site), replacement);
      await site.page.clock.fastForward(10 * 60 * 1000);
      assert.equal(await storedDraft(site), null);
    });

    await scenario('returning from Help after a clock rollback keeps the elapsed deadline', async site => {
      await interruptSave(site);
      await site.page.clock.fastForward(10 * 60 * 1000);
      const now = await site.page.evaluate(() => Date.now());
      await site.page.clock.setSystemTime(now - 10 * 60 * 1000);
      await site.throughHelpAndBack();
      assert.equal(await site.editor.inputValue(), older);
      await site.page.clock.fastForward(6 * 60 * 1000);
      assert.equal(await storedDraft(site), null);
      await site.page.reload();
      await site.ready();
      assert.equal(await site.editor.inputValue(), 'First version');
    });

    await scenario('retries and refreshed Help keep a restored edit on its original deadline', async site => {
      await interruptSave(site);
      await site.editor.fill(newer);
      await site.page.clock.fastForward(10 * 60 * 1000);
      const now = await site.page.evaluate(() => Date.now());
      await site.page.clock.setSystemTime(now - 10 * 60 * 1000);
      await site.page.reload();
      await site.says('Your previous save was interrupted.');
      assert.equal(await site.editor.inputValue(), newer);
      for (let i = 0; i < 2; i++) {
        await site.dropSave();
        await site.button('Retry save').click();
        await site.says('The save could not be confirmed.');
      }
      await visitHelp(site);
      await site.page.reload();
      await site.page.clock.fastForward(4 * 60 * 1000);
      assert.equal((await storedDraft(site)).body, newer);
      await site.page.clock.fastForward(2 * 60 * 1000);
      assert.equal(await storedDraft(site), null);
    });

    for (const expiry of ['16 minutes', 'a clock correction']) {
      await scenario(`freeing quota after ${expiry} cannot revive a failed edit`, async site => {
        await editAtQuota(site);
        const now = await site.page.evaluate(() => Date.now());
        if (expiry === '16 minutes') await site.page.clock.fastForward(16 * 60 * 1000);
        else {
          await site.page.clock.setSystemTime(now + 16 * 60 * 1000);
          await site.page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await site.page.clock.setSystemTime(now);
        }
        assert.equal(await storedDraft(site), null);
        await freeSpace(site);
        await visitHelp(site);
        assert.equal(await storedDraft(site), null);
        await site.page.goBack();
        await site.ready();
        assert.equal(await site.editor.inputValue(), 'First version');
      });
    }

    await scenario('Help cannot revive an expired interrupted save', async site => {
      await interruptSave(site);
      await site.page.clock.fastForward(16 * 60 * 1000);
      assert.equal(await storedDraft(site), null);
      assert.equal(await site.editor.inputValue(), older, 'The open editor still holds the text');
      await visitHelp(site);
      assert.equal(await storedDraft(site), null);
      await site.page.goBack();
      await site.ready();
      assert.equal(await site.editor.inputValue(), 'First version');
    });

    await scenario('an edit after expiry gets its own deadline, unchanged by Help', async site => {
      await interruptSave(site);
      await site.page.clock.fastForward(16 * 60 * 1000);
      await site.editor.fill(newer);
      const edited = await storedDraft(site);
      assert.equal(edited.body, newer);
      await site.page.clock.fastForward(14 * 60 * 1000);
      await visitHelp(site);
      assert.deepEqual(await storedDraft(site), edited);
      await site.page.clock.fastForward(2 * 60 * 1000);
      assert.equal(await storedDraft(site), null);
    });

    for (const [where, event] of [['editor', 'visibilitychange'], ['Help', 'focus'], ['reloaded Help', 'pageshow']]) {
      await scenario(`a suspended timer on ${where} checks expiry on ${event}`, async site => {
        const expires = await interruptSave(site);
        if (where !== 'editor') await visitHelp(site);
        if (where === 'reloaded Help') await site.page.reload();
        // Move wall time across the deadline without firing the timeout.
        await site.page.clock.setSystemTime(expires + 1000);
        await site.page.evaluate(name => {
          const target = name === 'visibilitychange' ? document : window;
          target.dispatchEvent(new Event(name));
        }, event);
        assert.equal(await storedDraft(site), null);
        if (where === 'editor') {
          // Correcting the clock after cleanup must not make the expired text eligible again.
          await site.page.clock.setSystemTime(expires - 10 * 60 * 1000);
          await site.dropSave();
          await site.button('Retry save').click();
          await site.says('The save could not be confirmed.');
          assert.equal(await storedDraft(site), null);
          await visitHelp(site);
          assert.equal(await storedDraft(site), null);
        }
      });
    }

    await scenario('a backward clock change cannot revive an expired draft through Reopen', async site => {
      const expires = await interruptSave(site);
      await site.page.clock.setSystemTime(expires - 25 * 60 * 1000);
      await site.page.clock.fastForward(16 * 60 * 1000);
      assert.equal(await storedDraft(site), null);
      await site.page.getByRole('link', { name: 'Reopen saved document' }).click();
      await site.ready();
      assert.equal(await site.editor.inputValue(), 'First version');
    });

    await scenario('a backward clock change cannot revive an expired draft on retry', async site => {
      const expires = await interruptSave(site);
      await site.page.clock.setSystemTime(expires - 25 * 60 * 1000);
      await site.page.clock.fastForward(16 * 60 * 1000);
      assert.equal(await storedDraft(site), null);
      await site.dropSave();
      await site.button('Retry save').click();
      await site.says('The save could not be confirmed.');
      assert.equal(await storedDraft(site), null);
    });

    await scenario('a suspended timer catches a clock jump without a lifecycle event', async site => {
      const expires = await interruptSave(site);
      await visitHelp(site);
      await site.page.clock.setSystemTime(expires + 1000);
      await site.page.clock.fastForward(60_000);
      assert.equal(await storedDraft(site), null);
    });

    await scenario('a draft expires while Help stays open', async site => {
      const storageKey = 'editor-pending-save';
      await site.createDocument();
      await site.page.clock.install();
      await site.editor.fill(newer);
      await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
      await site.editor.waitFor({ state: 'detached' });
      const storedDraft = () => site.page.evaluate(key => sessionStorage.getItem(key), storageKey);
      assert.equal(JSON.parse(await storedDraft()).body, newer);
      await site.page.clock.fastForward(14 * 60 * 1000);
      assert.equal(JSON.parse(await storedDraft()).body, newer, 'Help keeps the same draft before its expiry');
      await site.page.clock.fastForward(2 * 60 * 1000);
      assert.equal(await storedDraft(), null, 'The expired draft clears without reopening the editor');
      await site.page.goBack();
      assert.equal(await site.editor.inputValue(), 'First version');
    });

    await scenario('reopening the editor re-arms expiry for a subsequent Help visit', async site => {
      await site.createDocument();
      await site.page.clock.install();
      await site.editor.fill(newer);
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      await site.page.clock.fastForward(10 * 60 * 1000);
      await site.page.reload();
      await site.ready();
      assert.equal(await site.editor.inputValue(), newer);
      await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
      await site.editor.waitFor({ state: 'detached' });
      await site.page.clock.fastForward(6 * 60 * 1000);
      assert.equal(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')), null);
    });

    await scenario('an unchanged unsent draft expires on its original deadline', async site => {
      await site.createDocument();
      await site.page.clock.install();
      await site.editor.fill(newer);
      await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
      await site.editor.waitFor({ state: 'detached' });
      await site.page.clock.fastForward(10 * 60 * 1000);
      await site.page.goBack();
      await site.editor.waitFor();
      assert.equal(await site.editor.inputValue(), newer);
      await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
      await site.editor.waitFor({ state: 'detached' });
      await site.page.clock.fastForward(6 * 60 * 1000);
      assert.equal(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')), null);
    });

    await scenario('a draft expires after reloading Help directly', async site => {
      await site.createDocument();
      await site.page.clock.install();
      await site.editor.fill(newer);
      await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
      await site.editor.waitFor({ state: 'detached' });
      await site.page.clock.fastForward(10 * 60 * 1000);
      await site.page.reload();
      await site.ready();
      assert.ok(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')));
      await site.page.clock.fastForward(6 * 60 * 1000);
      assert.equal(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')), null);
    });

    for (const link of ['Help and FAQs', 'Export help', 'Report a problem', 'Reopen saved document']) {
      await scenario(`an interrupted draft expires on its original deadline through ${link}`, async site => {
        await site.createDocument();
        await site.page.clock.install();
        await site.editor.fill(newer);
        await site.dropSave();
        await site.button('Save changes').click();
        await site.says('The save could not be confirmed.');
        await site.page.clock.fastForward(10 * 60 * 1000);
        await site.page.getByRole('link', { name: link }).click();
        if (link === 'Reopen saved document') {
          await site.editor.waitFor();
          await site.ready();
          await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
        }
        await site.editor.waitFor({ state: 'detached' });
        await site.page.reload();
        await site.ready();
        await site.page.clock.fastForward(6 * 60 * 1000);
        assert.equal(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')), null);
      });
    }

    await scenario('a newer device save arrives before the native confirmation GET', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      await site.editor.evaluate((element, value) => { element.value = value; }, newer);
      access.beforeRequest = async url => {
        if (new URL(url, origin).searchParams.has('saved')) {
          access.beforeRequest = undefined;
          await site.saveElsewhere('Other device');
        }
      };
      try {
        await site.submitNative();
      } finally {
        access.beforeRequest = undefined;
      }
      assert.equal(await site.editor.inputValue(), 'Other device');
      assert.equal(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')), null);
    });

    await scenario('native confirmed save takes precedence over an older draft', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      await site.editor.evaluate((element, value) => { element.value = value; }, newer);
      await site.submitNative();
      assert.equal(await site.editor.inputValue(), newer);
      await site.page.reload();
      await site.ready();
      assert.equal(await site.editor.inputValue(), newer);
    });

    await scenario('a native save clears the older draft retained after multiple full-storage attempts', async site => {
      await retryWithFullStorage(site);
      await site.dropSave();
      await site.button('Retry save').click();
      await site.says('The save could not be confirmed.');
      await site.submitNative();
      await site.saved();
      assert.equal(await site.editor.inputValue(), newer);
      const receiptUrl = site.page.url();
      assert.ok(new URL(receiptUrl).searchParams.has('saved'));
      assert.ok(!(await site.context.cookies()).some(cookie => cookie.name.startsWith('__Host-document-native-save-')));
      await site.editor.fill('A new draft after confirmation');
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      await site.page.goto(receiptUrl);
      await site.ready();
      assert.equal(await site.editor.inputValue(), 'A new draft after confirmation');
    });

    await scenario('a native save from a fresh page replaces an older tab draft', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      const scripts = '**/_app/**/*.js';
      await site.page.route(scripts, route => route.abort());
      await site.open();
      assert.equal(await site.editor.inputValue(), 'First version', 'Page scripts have not restored the draft');
      await site.editor.fill(newer);
      await site.page.unroute(scripts);
      await site.submitNative();
      await site.saved();
      assert.equal(await site.editor.inputValue(), newer);
    });

    await scenario('a native confirmation clears an older draft when editor scripts fail', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      const scripts = '**/_app/**/*.js';
      await site.page.route(scripts, route => route.abort());
      await site.editor.evaluate((element, value) => { element.value = value; }, newer);
      await site.submitNative();
      assert.equal(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')), null);
      await site.page.unroute(scripts);
      await site.page.reload();
      await site.ready();
      assert.equal(await site.editor.inputValue(), newer);
    });

    await scenario('a native save preserves a copy-only draft for a deleted document', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await access.deleteDocument();
      await site.button('Save changes').click();
      await site.copyOnly(older);
      const scripts = '**/_app/**/*.js';
      await site.page.route(scripts, route => route.abort());
      await site.open();
      await site.editor.fill(newer);
      await site.page.unroute(scripts);
      await site.submitNative();
      await site.says('This document is no longer available. Copy your draft to keep your changes.');
      assert.equal(await site.editor.inputValue(), older);
      assert.equal(await access.countDocuments(), 1);
    });

    await scenario('two tabs can read their own native save confirmations', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      const snapshot = await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save'));
      const other = await site.context.newPage();
      try {
        await other.goto(origin);
        await other.waitForLoadState('networkidle');
        await other.evaluate(value => sessionStorage.setItem('editor-pending-save', value), snapshot);
        const confirm = /[?&]saved=/;
        const proceed = Promise.withResolvers();
        let held = 0;
        access.beforeRequest = async url => {
          if (!confirm.test(url)) return;
          held++;
          await proceed.promise;
        };
        const otherEditor = other.getByRole('textbox', { name: 'Document Markdown' });
        await site.editor.evaluate((element, value) => { element.value = value; }, newer);
        await otherEditor.evaluate((element, value) => { element.value = value; }, newer);
        const firstReceipt = site.page.waitForRequest(request => confirm.test(request.url()), { timeout: 10_000 });
        const first = site.submitNative();
        try {
          await firstReceipt;
          const secondReceipt = other.waitForRequest(request => confirm.test(request.url()), { timeout: 10_000 });
          await other.locator('form[action^="/?/save"]').evaluate(form => form.submit());
          await secondReceipt;
        } finally {
          proceed.resolve();
        }
        await Promise.all([first, other.waitForURL(confirm)]);
        assert.equal(held, 2, 'Both receipt requests overlapped before reaching the Worker');
        await other.waitForLoadState('networkidle');
        assert.equal(await site.editor.inputValue(), newer);
        assert.equal(await otherEditor.inputValue(), newer);
      } finally {
        access.beforeRequest = undefined;
        await other.close();
      }
    });

    await scenario('one unused native receipt cannot delete a newer or unrelated draft', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      const original = await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save'));
      const other = await site.context.newPage();
      const confirmation = Promise.withResolvers();
      try {
        await other.goto(origin);
        await other.evaluate(value => sessionStorage.setItem('editor-pending-save', value), original);
        access.beforeRequest = url => {
          if (!new URL(url, origin).searchParams.has('saved')) return;
          confirmation.resolve(new URL(url, origin).href);
          return false;
        };
        await site.editor.evaluate((element, value) => { element.value = value; }, newer);
        await site.page.locator('form[action^="/?/save"]').evaluate(form => form.submit());
        const receiptUrl = await confirmation.promise;
        access.beforeRequest = undefined;
        await site.open();
        await site.editor.fill('A new draft after the interrupted redirect');
        await site.dropSave();
        await site.button('Save changes').click();
        await site.says('The save could not be confirmed.');

        const arrivals = Promise.withResolvers();
        let held = 0;
        access.beforeRequest = url => {
          if (new URL(url, origin).href !== receiptUrl) return;
          if (++held === 2) arrivals.resolve();
          return arrivals.promise;
        };
        await Promise.all([site.page.goto(receiptUrl), other.goto(receiptUrl)]);
        await Promise.all([site.ready(), other.waitForLoadState('networkidle')]);
        assert.equal(held, 2);
        assert.equal(await site.editor.inputValue(), 'A new draft after the interrupted redirect');
        assert.equal(await other.getByRole('textbox', { name: 'Document Markdown' }).inputValue(), newer);
      } finally {
        access.beforeRequest = undefined;
        await other.close();
      }
    });

    await scenario('a native save of another document preserves an outstanding first-create draft', async site => {
      await site.editor.fill(older);
      await site.dropSave();
      await site.button('Create document').click();
      await site.says('The save could not be confirmed.');
      const original = await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save'));
      const other = await site.context.newPage();
      try {
        await other.goto(origin);
        await other.waitForLoadState('networkidle');
        await other.getByRole('textbox', { name: 'Document Markdown' }).fill('Created in the other tab');
        await other.getByRole('button', { name: 'Create document' }).click();
        await other.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
      } finally {
        await other.close();
      }
      await site.page.route('**/_app/**/*.js', route => route.abort());
      await site.open();
      await site.editor.fill(newer);
      await site.submitNative();
      assert.equal(await site.editor.inputValue(), newer);
      assert.equal(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')), original);
    });

    await scenario('a native retry from a recoverable error still captures its draft receipt', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      await site.page.route('**/_app/**/*.js', route => route.abort());
      await site.open();
      await site.editor.fill(newer);
      access.documentsOff = true;
      await site.submitNative();
      await site.says('Save could not be confirmed.');
      assert.equal(await site.editor.inputValue(), newer);
      access.documentsOff = false;
      await site.submitNative();
      assert.equal(await site.editor.inputValue(), newer);
      assert.equal(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')), null);
    });

    await scenario('a link after a reload settled a lost reply', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await site.dropReply();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      await site.page.reload();
      await site.saved();
      await site.ready();
      await site.editor.fill(newer);
      // Recovered unsent text lives only in the writable editor between visits.
      for (let i = 0; i < 2; i++) {
        await site.throughHelpAndBack();
        await site.unsaved();
        assert.equal(await site.editor.inputValue(), newer);
      }
    });

    for (const native of [false, true]) {
      await scenario(`an account switch clears the previous draft before Help after a ${native ? 'native' : 'enhanced'} retry`, async site => {
        await site.createDocument();
        await site.editor.fill(older);
        await site.dropSave();
        await site.button('Save changes').click();
        await site.says('The save could not be confirmed.');
        await site.signIn('different-account');
        assert.ok(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')));
        if (native) await site.submitNative();
        else await site.button('Retry save').click();
        await site.says('A different account is signed in now.');
        assert.equal(await site.editor.inputValue(), older, 'The original editor can still copy its text');
        await site.page.waitForFunction(() => sessionStorage.getItem('editor-pending-save') === null);
        await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
        await site.editor.waitFor({ state: 'detached' });
        assert.equal(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')), null);
      });
    }

    await scenario('a refusal after the member signed in again', async site => {
      await site.createDocument();
      await site.editor.fill(newer);
      await access.deleteDocument();
      await site.signIn();
      await site.button('Save changes').click();
      await site.copyOnly(newer);
      await site.open();
      await site.copyOnly(newer);
    });

    await scenario('a native save refused while the account is closing', async site => {
      await site.createDocument();
      await site.dropSave();
      await site.editor.fill(older);
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      await site.editor.fill(newer);
      access.closing = true;
      await site.submitNative();
      await site.says('You cannot save this document. Copy your draft');
      assert.equal(await site.editor.inputValue(), newer);
      await site.page.reload();
      await site.says('You cannot save right now. Copy your draft');
      assert.equal(await site.editor.inputValue(), newer);
      await site.revisit();
      await site.says('You cannot save right now. Copy your draft');
      assert.equal(await site.editor.inputValue(), newer);
      access.closing = false;
      await site.open();
      await site.says('Your previous save was interrupted.');
      assert.equal(await site.editor.inputValue(), newer);
    });

    for (const limit of ['documentsOff', 'siteOff']) {
      for (const first of [true, false]) {
        await scenario(`a ${first ? 'first save' : 'later save'} during an outage (${limit})`, async site => {
          if (!first) await site.createDocument();
          await site.editor.fill(older);
          access[limit] = true;
          await site.button(first ? 'Create document' : 'Save changes').click();
          await site.says(/Request ID/);
          assert.equal(await site.editor.inputValue(), older);
          assert.equal(await site.editor.isEditable(), true);
          await site.editor.fill(newer);
          await site.page.reload();
          await site.ready();
          access[limit] = false;
          await site.open();
          await site.says('Your previous save was interrupted.');
          assert.equal(await site.editor.inputValue(), newer);
          await site.button(first ? 'Retry creating document' : 'Retry save').click();
          await site.saved();
          await site.open();
          assert.equal(await site.editor.inputValue(), newer);
          assert.equal(await access.countDocuments(), 1);
        });
      }
    }

    await scenario('a native save during an outage, then a deletion', async site => {
      await site.createDocument();
      await site.editor.fill(newer);
      await site.clearRevision();
      access.documentsOff = true;
      await site.submitNative();
      await site.says('Save could not be confirmed.');
      assert.equal(await site.editor.inputValue(), newer);
      access.documentsOff = false;
      await access.deleteDocument();
      await site.button('Retry save').click();
      await site.copyOnly(newer);
      await site.hiddenFromNextMember();
    });

    async function interruptDocSave(site, first) {
      await site.createDocument();
      await site.editor.fill(older);
      await site[first]();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
    }

    async function retryWithFullStorage(site, first = 'dropSave') {
      await interruptDocSave(site, first);
      // The last failed draft fits, but neither the next edit nor its retry can replace it.
      await site.page.evaluate(() => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (this === sessionStorage && key === 'editor-pending-save') throw new DOMException('Full', 'QuotaExceededError');
          set.call(this, key, value);
        };
      });
      await site.editor.fill(newer);
    }

    async function holdRetryThroughHelp(site) {
      // Pause before the network so Playwright can fail another save to the same URL.
      await site.page.evaluate(() => {
        window.releaseSave = undefined;
        const send = window.fetch;
        window.fetch = async (...args) => {
          const [input] = args;
          if (new URL(input instanceof Request ? input.url : input, location.href).search.startsWith('?/save')) {
            window.fetch = send;
            await new Promise(resolve => { window.releaseSave = resolve; });
          }
          return send(...args);
        };
      });
      await site.button('Retry save').click();
      await site.page.waitForFunction(() => window.releaseSave !== undefined);
      await site.throughHelpAndBack();
    }

    async function releaseHeldSuccess(site) {
      const replied = site.page.waitForResponse(reply => isSave(new URL(reply.url())));
      await site.page.evaluate(() => window.releaseSave());
      const reply = await replied;
      assert.equal((await reply.json()).type, 'success');
      await site.ready();
    }

    const finalText = 'C'.repeat(100);

    for (const body of [older, 'Document B']) {
      await scenario(`opening another document preserves an unsaved draft (identical body: ${body === older})`, async site => {
        const { page, editor } = site;
        await site.createDocument();
        const link = page.getByRole('link', { name: 'Export text' });
        const idA = new URL(await link.getAttribute('href'), origin).searchParams.get('document');
        const restoreA = await access.snapshotDocument();
        await access.deleteDocument();
        const { id: idB } = await site.saveElsewhere(body, 'Create document');
        assert.ok(idA && idB && idA !== idB);
        const restoreB = await access.snapshotDocument();

        const open = async id => {
          assert.equal((await page.goto(origin + '/?document=' + id)).status(), 200);
          await site.ready();
        };
        await restoreA();
        await open(idA);
        await editor.fill(older);
        await site.unsaved();
        await page.getByRole('link', { name: 'Help and FAQs' }).click();
        await editor.waitFor({ state: 'detached' });
        const pending = await storedDraft(site);
        assert.equal(pending.target, idA);
        assert.equal(pending.body, older);
        assert.deepEqual(pending.sent, []);

        await restoreB();
        await open(idB);
        const bodyOnB = await editor.inputValue();
        const pendingOnB = await storedDraft(site);

        await restoreA();
        await open(idA);
        assert.deepEqual(
          { bodyOnB, pendingOnB, bodyOnA: await editor.inputValue() },
          { bodyOnB: body, pendingOnB: pending, bodyOnA: older }
        );
        await site.unsaved();
      });
    }

    // Exhaust the browser's real quota, leaving less than 64 characters free.
    async function fillStorageTight(site) {
      await site.page.evaluate(() => {
        for (let size = 1024 * 1024; size >= 32; size /= 8) {
          const block = 'x'.repeat(size);
          try {
            while (true) sessionStorage.setItem('fill-' + sessionStorage.length, block);
          } catch (error) {
            if (error.name !== 'QuotaExceededError') throw error;
          }
        }
      });
    }

    for (const [expired, replacement] of [
      [false], [true], [false, 'before reply'], [true, 'before reply'], [false, 'during return read']
    ]) {
      await scenario(`a late save with full storage and another document's draft (expired: ${expired}, replacement: ${replacement ?? 'none'})`, async site => {
        const { page, editor } = site;
        await site.createDocument();
        await site.dropSave();
        await editor.fill(older);
        await site.button('Save changes').click();
        await site.says('The save could not be confirmed.');
        const original = await storedDraft(site);
        await access.deleteDocument();
        await site.saveElsewhere('Document B', 'Create document');
        await site.open();
        assert.equal(await editor.inputValue(), 'Document B');
        assert.deepEqual(await storedDraft(site), original);
        await fillStorageTight(site);
        await editor.fill(finalText.repeat(10));
        const revision = await page.locator('input[name="save"]').inputValue();
        const held = Promise.withResolvers();
        const release = Promise.withResolvers();
        access.beforePut = () => {
          held.resolve();
          return release.promise;
        };
        try {
          const reply = page.waitForResponse(response => isSave(new URL(response.url())));
          await site.button('Save changes').click();
          await held.promise;
          assert.deepEqual(await storedDraft(site), original);
          if (expired) await page.clock.setFixedTime(original.expires);
          if (replacement) {
            await site.throughHelpAndBack();
            await editor.fill('C');
            await site.unsaved();
          }
          access.readOnly = true;
          const racing = replacement === 'during return read';
          if (racing) await holdNextRead(page);
          const opened = site.throughHelpAndBack();
          if (racing) await page.waitForFunction(() => !!window.releaseRead);
          else {
            await opened;
            assert.equal(await editor.inputValue(), replacement ? 'C' : 'Document B');
          }
          const reads = trackReads(page);
          release.resolve();
          assert.equal((await (await reply).json()).type, 'success');
          if (racing) await page.evaluate(() => window.releaseRead());
          await opened;
          if (replacement) {
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            assert.equal((await storedDraft(site)).body, 'C');
            assert.deepEqual(reads, []);
            assert.equal(await editor.inputValue(), 'C');
            await site.says('You cannot save right now.');
            return;
          }
          await page.locator(`select[name="revision"] option[value="${revision}"]`).waitFor({ state: 'attached', timeout: 5000 });
          assert.deepEqual(await storedDraft(site), expired ? null : original);
          assert.ok(await editor.inputValue() === finalText.repeat(10));
          await site.saved();
        } finally {
          release.resolve();
          access.beforePut = undefined;
        }
      });
    }

    function trackReads(page) {
      const reads = [];
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (request.isNavigationRequest() || path === '/__data.json') reads.push(path);
      });
      return reads;
    }

    // Keep the write behind the return reads, then deliver the real action response.
    async function holdAcrossVisits(site, creating, exercise, { unchanged = false } = {}) {
      const { page, editor } = site;
      if (!creating) await site.createDocument();
      if (!unchanged) await editor.fill(older);
      const put = Promise.withResolvers();
      const release = Promise.withResolvers();
      access.beforePut = () => {
        put.resolve();
        return release.promise;
      };
      try {
        await site.button(creating ? 'Create document' : 'Save changes').click();
        await put.promise;
        const original = await storedDraft(site);
        await site.throughHelpAndBack();
        if (unchanged) await site.saved();
        else await site.says('Your previous save was interrupted.');
        assert.equal(await editor.isEditable(), true);
        await page.clock.setFixedTime(original.expires - 10_000);
        await exercise(original, async () => {
          const reply = page.waitForResponse(response => isSave(new URL(response.url())));
          release.resolve();
          const ack = await (await reply).json();
          assert.equal(ack.type, 'success');
          assert.ok(ack.data.includes(original.sent.at(-1)));
          await site.ready();
        });
      } finally {
        release.resolve();
        access.beforePut = undefined;
      }
    }

    for (const creating of [true, false]) {
      for (const visits of [1, 2]) {
        await scenario(`a held ${creating ? 'create' : 'update'} across a writable visit and ${visits} read-only ${visits === 1 ? 'visit' : 'visits'}`, site =>
          holdAcrossVisits(site, creating, async (original, acknowledge) => {
            const { page, editor } = site;
            access.readOnly = true;
            for (let i = 0; i < visits; i++) {
              await site.throughHelpAndBack();
              await site.says('You cannot save right now.');
              assert.equal(await editor.isEditable(), false);
            }
            const pending = await storedDraft(site);
            const reads = trackReads(page);
            await acknowledge();
            assert.deepEqual(pending, original);
            await site.saved();
            assert.equal(await storedDraft(site), null);
            assert.equal(await editor.inputValue(), older);
            assert.equal(await page.locator('select[name="revision"]').inputValue(), original.sent.at(-1));
            assert.equal((await page.getByRole('alert').textContent()).trim(), '');
            assert.deepEqual(reads, ['/__data.json']);
          }));
      }
    }

    await scenario('editing back to the submitted text gives the draft its own deadline', site =>
      holdAcrossVisits(site, false, async (original, acknowledge) => {
        await site.editor.fill(newer);
        await site.editor.fill(older);
        const replacement = await storedDraft(site);
        assert.ok(replacement.expires > original.expires);
        assert.ok(replacement.end > original.end);
        assert.notEqual(replacement.snapshotId, original.snapshotId);
        assert.deepEqual({ ...replacement, expires: original.expires, end: original.end, snapshotId: original.snapshotId }, original);
        access.readOnly = true;
        await site.throughHelpAndBack();
        const reads = trackReads(site.page);
        await acknowledge();
        assert.deepEqual(await storedDraft(site), replacement);
        await site.says('You cannot save right now.');
        assert.deepEqual(reads, []);
      }));

    for (const creating of [true, false]) {
      await scenario(`an unchanged writable visit respects expiry before a late ${creating ? 'create' : 'update'}`, site =>
        holdAcrossVisits(site, creating, async (original, acknowledge) => {
          access.readOnly = true;
          await site.throughHelpAndBack();
          assert.equal(await site.editor.inputValue(), older);
          await site.page.clock.setFixedTime(original.expires);
          await site.throughHelpAndBack();
          assert.equal(await storedDraft(site), null);
          assert.equal(await site.editor.inputValue(), creating ? '' : 'First version');
          await acknowledge();
          await site.saved();
          assert.equal(await site.editor.inputValue(), older);
        }));
    }

    for (const edit of [false, true]) {
      await scenario(`a return read confirms the held save before an external edit (local edit: ${edit})`, async site => {
        const { page, editor } = site;
        await site.holdSuccess();
        const pending = await storedDraft(site);
        const reads = trackReads(page);
        await page.goBack();
        await site.saved();
        assert.equal(await editor.inputValue(), older);
        assert.equal(await page.locator('select[name="revision"]').inputValue(), pending.sent.at(-1));
        if (edit) await editor.fill('Local draft');

        await page.getByRole('link', { name: 'Help and FAQs' }).click();
        await editor.waitFor({ state: 'detached' });
        await site.saveElsewhere(newer);
        const read = page.waitForResponse(reply => new URL(reply.url()).pathname === '/__data.json');
        await page.goBack();
        assert.ok((await (await read).text()).includes(newer));
        await editor.waitFor();
        await site.ready();
        assert.equal(await editor.isEditable(), true);
        await site.releaseSuccess();
        assert.equal(await editor.inputValue(), edit ? 'Local draft' : newer);
        assert.equal((await page.getByRole('alert').textContent()).trim(), '');
        if (edit) await site.unsaved();
        else await site.saved();
        assert.deepEqual(reads, ['/__data.json', '/__data.json']);
      });
    }

    for (const creating of [true, false]) {
      await scenario(`a late ${creating ? 'create' : 'update'} preserves a newer saved read-only revision during an outage`, async site => {
        const { page, editor } = site;
        if (!creating) await site.createDocument();
        await editor.fill('B');
        const ack = await site.holdThroughHelp(creating ? 'Create document' : 'Save changes');
        const pending = await storedDraft(site);
        const { id, revision } = await site.saveElsewhere('B');
        assert.ok(ack.data.includes(id) && ack.data.includes(pending.sent.at(-1)));
        assert.ok(revision && revision !== pending.sent.at(-1));
        access.readOnly = true;
        await page.goBack();
        await site.saved();
        const head = page.locator('select[name="revision"]');
        assert.equal(await head.inputValue(), revision);
        await tabTo(page, editor);
        const reads = trackReads(page);
        access.failGet = true;
        await site.releaseSuccess();
        await page.waitForFunction(() => sessionStorage.getItem('editor-pending-save') === null);
        await site.ready();
        assert.deepEqual(reads, []);
        await assertFocused(editor);
        assert.equal(await editor.isEditable(), false);
        assert.equal(await editor.inputValue(), 'B');
        assert.equal(await head.inputValue(), revision);
        await site.saved();
        access.failGet = false;
        access.readOnly = false;
        await site.saveElsewhere(newer);
        await site.throughHelpAndBack();
        assert.equal(await editor.inputValue(), newer);
        await site.saved();
      });

      await scenario(`a stale read-only ${creating ? 'create' : 'update'} stays recoverable during a read outage`, site =>
        holdAcrossVisits(site, creating, async (original, acknowledge) => {
          access.readOnly = true;
          await site.throughHelpAndBack();
          await site.says('You cannot save right now.');
          await tabTo(site.page, site.editor);
          access.failGet = true;
          await acknowledge();
          await site.says('Could not refresh the saved document.');
          assert.ok(await site.page.getByRole('alert').locator('code').textContent());
          assert.equal(await site.page.getByRole('status').filter({ hasText: /^Saved$/ }).count(), 0);
          await assertFocused(site.editor);
          assert.equal(await site.editor.inputValue(), older);
          assert.equal(await storedDraft(site), null);
          access.failGet = false;
          await site.page.getByRole('link', { name: 'Reopen saved document' }).click();
          await site.saved();
          assert.equal(await site.page.locator('select[name="revision"]').inputValue(), original.sent.at(-1));
        }));
    }

    await scenario('a late update refreshes its actual predecessor even with identical text', site =>
      holdAcrossVisits(site, false, async (original, acknowledge) => {
        access.readOnly = true;
        await site.throughHelpAndBack();
        await tabTo(site.page, site.editor);
        await acknowledge();
        await site.page.locator(`select[name="revision"] option[value="${original.sent.at(-1)}"]`).waitFor({ state: 'attached' });
        await site.saved();
        await assertFocused(site.editor);
        assert.equal(await site.page.locator('select[name="revision"]').inputValue(), original.sent.at(-1));
      }, { unchanged: true }));

    await scenario('a late update leaves a changed read-only draft recoverable', site =>
      holdAcrossVisits(site, false, async (_, acknowledge) => {
        await site.editor.fill(newer);
        const changed = await storedDraft(site);
        assert.equal(changed.body, newer);
        access.readOnly = true;
        await site.throughHelpAndBack();
        await tabTo(site.page, site.editor);
        const reads = trackReads(site.page);
        await acknowledge();
        await site.says('You cannot save right now.');
        await assertFocused(site.editor);
        assert.equal(await site.editor.inputValue(), newer);
        assert.deepEqual(await storedDraft(site), changed);
        assert.deepEqual(reads, []);
      }));

    for (const replace of [false, true]) {
      await scenario(`a return read of identical text does not own the held save (new document: ${replace})`, async site => {
        await site.holdSuccess();
        const pending = await storedDraft(site);
        if (replace) await access.deleteDocument();
        await site.saveElsewhere(older, replace ? 'Create document' : 'Save changes');
        await site.page.goBack();
        await site.saved();
        assert.notEqual(await site.page.locator('select[name="revision"]').inputValue(), pending.sent.at(-1));
        assert.deepEqual(await storedDraft(site), pending);
        await site.releaseSuccess();
        await site.page.waitForFunction(() => sessionStorage.getItem('editor-pending-save') === null);
        assert.equal(await site.editor.inputValue(), older);
        await site.saved();
      });
    }

    // Pause just this response at the browser, leaving later navigations free to read.
    function holdNextRead(page, fail = false) {
      return page.evaluate(fail => {
        const send = window.fetch;
        window.fetch = async (...args) => {
          const response = await send(...args);
          if (new URL(response.url).pathname === '/__data.json') {
            window.fetch = send;
            await new Promise(resolve => { window.releaseRead = resolve; });
            if (fail) throw new TypeError('Failed to fetch');
          }
          return response;
        };
      }, fail);
    }

    for (const [action, outcome] of [
      ['Save changes', 'completes'],
      ['Create document', 'completes'],
      ['Save changes', 'is lost'],
      ['Save changes', 'is lost after a newer edit']
    ]) {
      await scenario(`confirmed read-only refresh ${outcome} (${action})`, async site => {
        const { page, editor } = site;
        if (action === 'Save changes') await site.createDocument();
        await editor.fill(older);
        const put = Promise.withResolvers();
        const release = Promise.withResolvers();
        access.beforePut = () => {
          put.resolve();
          return release.promise;
        };
        try {
          const form = page.locator('form[aria-labelledby="doc"]');
          const status = form.getByRole('status');
          const alert = form.getByRole('alert');
          const reply = page.waitForResponse(response => isSave(new URL(response.url())));
          await site.button(action).click();
          await put.promise;
          access.readOnly = true;
          await site.throughHelpAndBack();
          await site.says('You cannot save right now.');
          assert.equal((await status.textContent()).trim(), '');

          await holdNextRead(page, outcome !== 'completes');
          release.resolve();
          assert.equal((await (await reply).json()).type, 'success');
          await page.waitForFunction(() => !!window.releaseRead);
          assert.equal(await storedDraft(site), null);
          assert.equal(await editor.isEditable(), false);
          assert.equal(await editor.inputValue(), older);
          assert.deepEqual({
            status: (await status.textContent()).trim(),
            alert: (await alert.textContent()).trim()
          }, { status: 'Refreshing saved document…', alert: '' });

          if (outcome === 'is lost after a newer edit') {
            access.readOnly = false;
            await site.throughHelpAndBack();
            await editor.fill(newer);
            await site.unsaved();
          }
          await page.evaluate(() => window.releaseRead());
          if (outcome === 'is lost') {
            await site.says('Could not refresh the saved document.');
            assert.ok((await alert.locator('code').textContent()).trim());
            assert.equal((await status.textContent()).trim(), '');
            assert.equal(await editor.inputValue(), older);
            await page.getByRole('link', { name: 'Reopen saved document' }).click();
          }
          if (outcome === 'is lost after a newer edit') {
            await site.ready();
            assert.equal(await editor.inputValue(), newer);
            await site.unsaved();
          } else {
            await site.saved();
            assert.equal(await editor.inputValue(), older);
            assert.equal(await editor.isEditable(), false);
          }
          assert.equal((await page.getByRole('alert').textContent()).trim(), '');
        } finally {
          release.resolve();
          access.beforePut = undefined;
        }
      });
    }

    const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
    for (const [mode, options, encode] of [
      ['phone', phone],
      ['desktop'],
      ['whitespace', undefined, value => JSON.stringify(value, null, 2)],
      ['reordered integer keys', undefined, value => '{"10":"extra","2":true,' + JSON.stringify(value).slice(1)]
    ]) {
      await scenario(`a confirmation read survives losing the retry reply offline (${mode})`, async site => {
        const { page, context, editor } = site;
        await interruptSave(site, 'dropSave');
        if (encode) {
          const raw = encode(await storedDraft(site));
          await page.evaluate(value => sessionStorage.setItem('editor-pending-save', value), raw);
        }
        await fillStorageTight(site);
        await editor.fill(finalText);
        const revision = await page.locator('input[name="save"]').inputValue();
        const ack = await site.holdThroughHelp('Retry save');
        assert.ok(ack.data.includes(revision));
        assert.equal((await storedDraft(site)).body, older);

        const reads = trackReads(page);
        await page.goBack();
        await site.saved();
        assert.equal(await page.locator('select[name="revision"]').inputValue(), revision);
        assert.equal(await editor.inputValue(), finalText);
        const atRead = await storedDraft(site);
        await context.setOffline(true);
        await page.evaluate(() => window.loseSave());
        await site.ready();
        await site.saved();
        await context.setOffline(false);
        await page.reload();
        await site.ready();
        assert.equal(await editor.inputValue(), finalText);
        await site.saved();
        assert.equal(await storedDraft(site), null);
        assert.equal(atRead, null);
        assert.deepEqual(reads, ['/__data.json', '/']);
      }, options);
    }

    await scenario('a confirmation read preserves replacement text with the same save IDs', async site => {
      await interruptSave(site, 'dropSave');
      await fillStorageTight(site);
      await site.editor.fill(finalText);
      await site.holdThroughHelp('Retry save');
      const replacement = { ...await storedDraft(site), body: 'Different' };
      await site.page.evaluate(value => sessionStorage.setItem('editor-pending-save', JSON.stringify(value)), replacement);
      await site.page.goBack();
      await site.says('A newer revision exists.');
      await site.releaseSuccess();
      assert.deepEqual(await storedDraft(site), replacement);
      assert.equal(await site.editor.inputValue(), replacement.body);
    });

    await scenario('a confirmation read preserves an independently rewritten draft with the same fields', async site => {
      const { page, editor } = site;
      await interruptSave(site, 'dropSave');
      await page.evaluate(() => sessionStorage.setItem('reserve', 'x'.repeat(512)));
      await fillStorageTight(site);
      await editor.fill(finalText);
      await site.holdThroughHelp('Retry save');

      const replacement = JSON.stringify(await storedDraft(site), null, 2);
      await page.evaluate(value => {
        sessionStorage.removeItem('reserve');
        sessionStorage.setItem('editor-pending-save', value);
      }, replacement);
      await page.goBack();
      await site.says('A newer revision exists.');
      await site.releaseSuccess();
      assert.equal(await editor.inputValue(), older);
      assert.equal(await page.evaluate(() => sessionStorage.getItem('editor-pending-save')), replacement);
    });

    for (const creating of [true, false]) {
      for (const mode of ['read-only', 'editable', 'later edit']) {
        await scenario(`a confirmed ${creating ? 'creation' : 'update'} outgrows its fallback (${mode})`, async site => {
          const { page, editor } = site;
          if (!creating) await site.createDocument();
          await editor.fill('old');
          await site.dropSave();
          await site.button(creating ? 'Create document' : 'Save changes').click();
          await site.says('The save could not be confirmed.');
          await fillStorageTight(site);
          const text = 'x'.repeat(136);
          await editor.fill(text);
          const revision = await page.locator('input[name="save"]').inputValue();

          // The return read sees the new head before the editor gets the save reply.
          const ack = await site.holdThroughHelp(creating ? 'Retry creating document' : 'Retry save');
          assert.ok(ack.data.includes(revision));
          assert.equal((await storedDraft(site)).body, 'old');
          access.readOnly = mode === 'read-only';
          const reads = trackReads(page);
          const read = page.waitForResponse(reply => new URL(reply.url()).pathname === '/__data.json');
          await page.goBack();
          const data = await (await read).text();
          assert.ok(data.includes(revision) && data.includes(text));
          await editor.waitFor();
          await tabTo(page, editor);
          assert.equal(await storedDraft(site), null);
          if (mode === 'later edit') await editor.fill(text + '!');
          await site.releaseSuccess();
          await page.waitForFunction(() => sessionStorage.getItem('editor-pending-save') === null);

          await assertFocused(editor);
          assert.equal(await editor.isEditable(), !access.readOnly);
          assert.equal(await editor.inputValue(), mode === 'later edit' ? text + '!' : text);
          assert.equal(await page.locator('select[name="revision"]').inputValue(), revision);
          assert.equal((await page.getByRole('alert').textContent()).trim(), '');
          if (mode === 'later edit') await site.unsaved();
          else await site.saved();
          assert.deepEqual(reads, ['/__data.json']);
          const link = page.getByRole('link', { name: 'Export text' });
          const id = new URL(await link.getAttribute('href'), origin).searchParams.get('document');
          assert.ok(id && ack.data.includes(id));
          assert.equal((await downloadWithKeyboard(page, link, 'document.txt')).trim(), text);
        });
      }
    }

    for (const [storage, expected] of [
      ['available', finalText], ['full', undefined], ['partly freed', finalText],
      ['short draft only', older], ['return read pending', finalText]
    ]) {
      await scenario(`a late first create updates the empty read-only editor (${storage})`, async site => {
        const { page, editor } = site;
        const retry = storage === 'partly freed' || storage === 'short draft only';
        if (storage === 'partly freed') await page.evaluate(() => sessionStorage.setItem('reserve', 'x'.repeat(512)));
        if (storage === 'full' || storage === 'partly freed') await fillStorageTight(site);
        if (retry) {
          await editor.fill(older);
          await site.dropSave();
          await site.button('Create document').click();
          await site.says('The save could not be confirmed.');
          if (storage === 'partly freed') {
            assert.equal(await storedDraft(site), null);
            await page.evaluate(() => sessionStorage.removeItem('reserve'));
          } else await fillStorageTight(site);
        }
        await editor.fill(finalText);
        const revision = await page.locator('input[name="save"]').inputValue();
        const put = Promise.withResolvers();
        const release = Promise.withResolvers();
        try {
          access.beforePut = () => {
            put.resolve();
            return release.promise;
          };
          const reply = page.waitForResponse(response => isSave(new URL(response.url())));
          await site.button(retry ? 'Retry creating document' : 'Create document').click();
          await put.promise;
          assert.equal(await access.countDocuments(), 0);
          assert.equal((await storedDraft(site))?.body, expected);
          access.readOnly = true;
          const reads = trackReads(page);
          const racing = storage === 'return read pending';
          if (racing) await holdNextRead(page);
          const opened = site.throughHelpAndBack();
          if (racing) await page.waitForFunction(() => window.releaseRead !== undefined);
          else {
            await opened;
            assert.equal(await editor.isEditable(), false);
            assert.equal(await editor.inputValue(), expected ?? '');
            await tabTo(page, editor);
          }
          release.resolve();
          const ack = await (await reply).json();
          assert.equal(ack.type, 'success');
          await page.waitForFunction(() => sessionStorage.getItem('editor-pending-save') === null);
          if (racing) await page.evaluate(() => window.releaseRead());
          await opened;
          await site.saved();
          assert.equal(await editor.inputValue(), finalText);
          assert.equal(await editor.isEditable(), false);
          assert.equal((await page.getByRole('alert').textContent()).trim(), '');
          assert.equal(await page.locator('select[name="revision"]').inputValue(), revision);
          const link = page.getByRole('link', { name: 'Export text' });
          const id = new URL(await link.getAttribute('href'), origin).searchParams.get('document');
          assert.ok(id && ack.data.includes(id) && ack.data.includes(revision));
          assert.deepEqual(reads, ['/__data.json', '/__data.json']);
          if (!racing) await assertFocused(editor);
          assert.equal((await downloadWithKeyboard(page, link, 'document.txt')).trim(), finalText);
        } finally {
          release.resolve();
          access.beforePut = undefined;
        }
      });
    }

    await scenario('a late edit does not refresh an empty read-only editor after deletion', async site => {
      await site.holdSuccess();
      await access.deleteDocument();
      access.readOnly = true;
      const reads = trackReads(site.page);
      await site.page.goBack();
      await site.says('You cannot save right now.');
      await tabTo(site.page, site.editor);
      await site.releaseSuccess();
      await site.page.waitForFunction(() => sessionStorage.getItem('editor-pending-save') === null);
      await assertFocused(site.editor);
      assert.equal(await site.editor.inputValue(), older);
      assert.deepEqual(reads, ['/__data.json']);
    });

    for (const timing of ['on Help', 'after returning']) {
      await scenario(`a confirmation ${timing} leaves a different read-only document with identical text alone`, async site => {
        await site.holdSuccess();
        const { target } = await storedDraft(site);
        if (timing === 'on Help') await site.releaseSuccess();
        await access.deleteDocument();
        await site.saveElsewhere(older, 'Create document');
        access.readOnly = true;
        const reads = trackReads(site.page);
        await site.page.goBack();
        await site.ready();
        await site.saved();
        const link = site.page.getByRole('link', { name: 'Export text' });
        const id = new URL(await link.getAttribute('href'), origin).searchParams.get('document');
        assert.ok(id && id !== target);
        assert.equal(await site.editor.isEditable(), false);
        await tabTo(site.page, site.editor);
        if (timing === 'after returning') await site.releaseSuccess();
        await site.page.waitForFunction(() => sessionStorage.getItem('editor-pending-save') === null);
        await site.ready();
        assert.equal(await site.editor.inputValue(), older);
        await assertFocused(site.editor);
        assert.deepEqual(reads, ['/__data.json'], 'Only the return from Help should read the document');
      });
    }

    for (const [body, timing] of [
      ['C', 'after return'], ['B', 'after return'], ['C', 'on Help'],
      ['C', 'during return'], ['C', 'rejected after return'], ['C', 'after another save']
    ]) {
      await scenario(`a held acknowledgement refresh (${timing}) leaves the replacement with text ${body} alone`, async site => {
        const { page, editor } = site;
        await site.createDocument();
        await editor.fill('B');
        const put = Promise.withResolvers();
        const release = Promise.withResolvers();
        access.beforePut = () => {
          put.resolve();
          return release.promise;
        };
        try {
          const reply = page.waitForResponse(response => isSave(new URL(response.url())));
          await site.button('Save changes').click();
          await put.promise;
          access.readOnly = true;
          await site.throughHelpAndBack();
          await site.says('You cannot save right now.');
          const { target } = await storedDraft(site);
          await holdNextRead(page, timing === 'rejected after return');
          access.beforePut = undefined;
          release.resolve();
          const ack = await (await reply).json();
          assert.equal(ack.type, 'success');
          assert.ok(ack.data.includes(target));
          await page.waitForFunction(() => !!window.releaseRead);
          assert.equal(await storedDraft(site), null);

          await page.getByRole('link', { name: 'Help and FAQs' }).click();
          await editor.waitFor({ state: 'detached' });
          const pendingOnHelp = await storedDraft(site);
          access.readOnly = false;
          await access.deleteDocument();
          const { id, revision } = await site.saveElsewhere(body, 'Create document');
          assert.ok(id && id !== target && revision);
          const finishRead = () => page.evaluate(() => window.releaseRead());
          if (timing === 'on Help') await finishRead();
          if (timing === 'during return') access.beforeGet = finishRead;
          access.readOnly = timing !== 'after another save';
          const read = page.waitForResponse(reply => new URL(reply.url()).pathname === '/__data.json');
          await page.goBack();
          const data = await (await read).text();
          assert.ok(data.includes(id) && data.includes(revision) && data.includes(JSON.stringify(body)));
          await editor.waitFor();
          let expected = body;
          let head = revision;
          if (!access.readOnly) {
            assert.equal(await editor.inputValue(), body);
            expected = 'D';
            head = await page.locator('input[name="save"]').inputValue();
            await editor.fill(expected);
            await site.button('Save changes').click();
            await site.saved();
          }
          if (timing !== 'on Help' && timing !== 'during return') await finishRead();
          await site.ready();
          assert.equal(await editor.inputValue(), expected);
          assert.equal(pendingOnHelp, null);
          assert.equal(await storedDraft(site), null);
          assert.equal(await page.locator('select[name="revision"]').inputValue(), head);
          assert.equal(await page.locator('form[action^="/?/save"]').getAttribute('action'), '/?/save&document=' + id);
          assert.deepEqual(await page.locator('a[download]').evaluateAll(links => links.map(a => a.getAttribute('href'))),
            ['txt', 'md', 'html'].map(format => '/export?format=' + format + '&document=' + id));
          assert.equal((await page.getByRole('alert').textContent()).trim(), '');
          await site.saved();
        } finally {
          release.resolve();
          access.beforePut = undefined;
          access.beforeGet = undefined;
        }
      });
    }

    for (const retries of [0, 2]) {
      await scenario(`a confirmation with no space for the first pending save after ${retries} failures`, async site => {
        await site.createDocument();
        await fillStorageTight(site);
        await site.editor.fill(older);
        for (let i = 0; i < retries; i++) {
          await site.dropSave();
          await site.button(i ? 'Retry save' : 'Save changes').click();
          await site.says('The save could not be confirmed.');
          assert.equal(await storedDraft(site), null);
        }
        if (retries) await site.editor.fill(newer);
        const put = Promise.withResolvers();
        const release = Promise.withResolvers();
        access.beforePut = () => {
          put.resolve();
          return release.promise;
        };
        try {
          const reply = site.page.waitForResponse(response => isSave(new URL(response.url())));
          await site.button(retries ? 'Retry save' : 'Save changes').click();
          await put.promise;
          assert.equal(await storedDraft(site), null);
          access.readOnly = true;
          await site.throughHelpAndBack();
          await site.saved();
          assert.equal(await site.editor.inputValue(), 'First version');
          await tabTo(site.page, site.editor);
          release.resolve();
          assert.equal((await (await reply).json()).type, 'success');
          const expected = retries ? newer : older;
          await site.page.waitForFunction(text => document.querySelector('textarea')?.value === text, expected);
          await site.saved();
          assert.equal(await site.editor.inputValue(), expected);
          assert.equal(await site.editor.isEditable(), false);
          await assertFocused(site.editor);
        } finally {
          release.resolve();
          access.beforePut = undefined;
        }
      });
    }

    // A reached the server, but the tab still has its unconfirmed draft.
    async function holdAfterLostReply(site, blocked = false) {
      const retry = blocked ? newer : 'B'.repeat(100);
      if (blocked) await retryWithFullStorage(site, 'dropReply');
      else {
        await interruptSave(site, 'dropReply');
        // Reserve room for the seen marker (and 'C' in C fits) while keeping the 100-char retry over quota.
        await site.page.evaluate(() => sessionStorage.setItem('reserve-seen', 'r'.repeat(24)));
        await fillStorageTight(site);
        await site.page.evaluate(() => sessionStorage.removeItem('reserve-seen'));
        await site.editor.fill(retry);
      }
      await holdRetryThroughHelp(site);
      await site.saved();
      assert.equal(await site.editor.inputValue(), older);
      assert.equal((await storedDraft(site)).body, older);
      return retry;
    }

    for (const mode of ['writes blocked', 'quota exhausted', 'C fits']) {
      await scenario(`a confirmed B after a failed C (${mode})`, async site => {
        const retry = await holdAfterLostReply(site, mode === 'writes blocked');
        const text = mode === 'quota exhausted' ? finalText : 'C';
        await site.editor.fill(text);
        await site.dropSave();
        await site.button('Save changes').click();
        await site.says('The save could not be confirmed.');
        const fits = mode === 'C fits';
        assert.equal((await storedDraft(site)).body, fits ? text : older);
        await releaseHeldSuccess(site);
        await site.says('The save could not be confirmed.');
        assert.equal(await site.editor.inputValue(), text);
        assert.equal(await site.editor.isEditable(), true);

        for (const visit of [site.throughHelpAndBack, () => site.page.reload().then(site.ready)]) {
          await visit();
          if (fits) {
            assert.equal(await site.editor.inputValue(), text);
            await site.says('A newer revision exists.');
          } else {
            assert.equal(await site.editor.inputValue(), retry);
            await site.saved();
            assert.equal(await storedDraft(site), null);
            assert.equal((await site.page.getByRole('alert').textContent()).trim(), '');
          }
        }
      });
    }

    await scenario('an exhausted tab drops the already-saved fallback without losing typed C', async site => {
      const retry = 'B'.repeat(100);
      await interruptSave(site, 'dropReply');
      await fillExact(site.page);
      await site.editor.fill(retry);
      await holdRetryThroughHelp(site);
      await site.saved();
      assert.equal(await site.editor.inputValue(), older);
      assert.equal(await storedDraft(site), null);

      await site.editor.fill(finalText);
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      await releaseHeldSuccess(site);
      await site.says('The save could not be confirmed.');
      assert.equal(await site.editor.inputValue(), finalText);
      assert.equal(await site.editor.isEditable(), true);

      for (const visit of [site.throughHelpAndBack, () => site.page.reload().then(site.ready)]) {
        await visit();
        assert.equal(await site.editor.inputValue(), retry);
        await site.saved();
        assert.equal(await storedDraft(site), null);
        assert.equal((await site.page.getByRole('alert').textContent()).trim(), '');
      }
    });

    async function failEditWithFullStorage(site, timing) {
      await holdAfterLostReply(site);
      const failB = async () => {
        await site.dropSave();
        const failed = site.page.waitForEvent('requestfailed', request => isSave(new URL(request.url())));
        await site.page.evaluate(() => window.releaseSave());
        await failed;
        await site.ready();
      };
      const fallback = await storedDraft(site);
      assert.equal(fallback.body, older);
      await site.editor.fill(finalText);
      if (timing === 'before C fails') await failB();
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      if (timing === 'after C fails') await failB();
      assert.deepEqual(await storedDraft(site), fallback);
      return { failB, fallback };
    }

    for (const timing of ['before C fails', 'after C fails', 'after C succeeds']) {
      await scenario(`a full tab reopens confirmed C when B fails ${timing}`, async site => {
        const { failB } = await failEditWithFullStorage(site, timing);
        await site.button('Retry save').click();
        await site.saved();
        if (timing === 'after C succeeds') await failB();
        await site.open();
        const fresh = await site.context.newPage();
        await fresh.goto(origin);
        await fresh.waitForLoadState('networkidle');
        await fresh.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
        assert.equal(await fresh.getByRole('textbox', { name: 'Document Markdown' }).inputValue(), finalText);
        assert.equal(await site.editor.inputValue(), finalText);
        await site.saved();
        assert.equal(await storedDraft(site), null);
        assert.equal((await site.page.getByRole('alert').textContent()).trim(), '');
      });
    }

    await scenario('a newer retry keeps the matching fallback and leaves a replacement draft alone', async site => {
      const { fallback } = await failEditWithFullStorage(site, 'after C fails');
      await holdRetryThroughHelp(site);
      assert.deepEqual(await storedDraft(site), fallback);

      // Even a change to just the text means this is no longer the retry's copy.
      const replacement = { ...fallback, body: 'Different' };
      await site.page.evaluate(value => sessionStorage.setItem('editor-pending-save', JSON.stringify(value)), replacement);
      await releaseHeldSuccess(site);
      assert.deepEqual(await storedDraft(site), replacement);
      await site.open();
      assert.equal(await site.editor.inputValue(), replacement.body);
    });

    await scenario('a late success after the reopened editor retried the same fallback draft', async site => {
      await retryWithFullStorage(site);
      await holdRetryThroughHelp(site);
      await site.says('Your previous save was interrupted.');
      assert.equal(await site.editor.inputValue(), older);

      // The member submits the recovered text again. Both retries still rely on the same stored copy.
      await site.dropSave();
      await site.button('Retry save').click();
      await site.says('The save could not be confirmed.');
      await releaseHeldSuccess(site);
      await site.says('The save could not be confirmed.');
      assert.equal(await site.editor.inputValue(), older);
      await site.open();
      assert.equal(await site.editor.inputValue(), older);
      await site.says('A newer revision exists.');
    });

    for (const confirmed of [true, false]) {
      await scenario(`a retry with full tab storage and a ${confirmed ? 'confirmed' : 'lost'} reply`, async site => {
        await retryWithFullStorage(site);
        if (!confirmed) await site.dropReply();
        await site.button('Retry save').click();
        if (confirmed) await site.saved();
        else await site.says('The save could not be confirmed.');
        await site.open();
        assert.equal(await site.editor.inputValue(), confirmed ? newer : older);
        if (confirmed) await site.saved();
        else await site.says('A newer revision exists.');
      });
    }

    for (const [change, expected] of [['edit', 'Other device'], ['deletion', '']]) {
      await scenario(`a save confirmed on Help followed by an external ${change}`, async site => {
        await site.holdSuccess();
        await site.releaseSuccess();
        if (expected) await site.saveElsewhere(expected);
        else await access.deleteDocument();
        await site.page.goBack();
        await site.ready();
        assert.equal(await site.editor.inputValue(), expected);
        assert.equal((await site.page.getByRole('alert').textContent()).trim(), '');
        await site.button(expected ? 'Save changes' : 'Create document').waitFor();
      });
    }

    for (const next of [true, false]) {
      await scenario(`a late success after ${next ? 'another' : 'the same'} member lost a new save of identical text`, async site => {
        await site.holdSuccess();
        if (next) await site.signIn('draft-other');
        await site.page.goBack();
        await site.ready();
        assert.equal(await site.editor.inputValue(), next ? '' : older);
        await site.editor.fill(older);
        await site.dropSave();
        await site.button(next ? 'Create document' : 'Save changes').click();
        await site.says('The save could not be confirmed.');
        await site.releaseSuccess();
        if (!next) await site.saveElsewhere('Other device');
        await site.open();
        assert.equal(await site.editor.inputValue(), older);
        await site.says(next ? 'Your previous save was interrupted.' : 'A newer revision exists.');
      });

      await scenario(`a slow reply after ${next ? 'the next' : 'the same'} member opened the editor again`, async site => {
        await site.createDocument();
        await site.editor.fill(newer);
        const release = Promise.withResolvers();
        await site.page.route(isSave, async route => {
          await release.promise;
          await route.continue();
        }, { times: 1 });
        await site.button('Save changes').click();
        if (next) await site.signIn('draft-slow-next');
        await site.revisit();
        if (next) await site.button('Create document').waitFor();
        else await site.says('Your previous save was interrupted.');
        const replied = site.page.waitForResponse(reply => isSave(new URL(reply.url())));
        release.resolve();
        await (await replied).finished();
        await site.page.waitForFunction(() => document.querySelector('p[role="status"]').textContent !== 'Saving…');
        assert.equal(await site.editor.inputValue(), next ? '' : newer);
        assert.equal(await site.editor.isEditable(), true);
        if (next) assert.ok(!(await site.page.content()).includes(newer), 'The next member sees no text');
        await site.open();
        assert.equal(await site.editor.inputValue(), next ? '' : newer);
      });
    }

    await scenario('a delayed HTTP 409 first save stays recoverable after a competing creation', async site => {
      const { page, editor } = site;
      await editor.fill('First A');
      await page.evaluate(() => {
        const send = window.fetch;
        window.fetch = async (...args) => {
          const url = typeof args[0] === 'string' ? args[0] : args[0].url;
          if (new URL(url, location.href).search.startsWith('?/save')) {
            window.fetch = send;
            await new Promise(resolve => { window.releaseSave = resolve; });
          }
          return send(...args);
        };
      });
      await site.button('Create document').click();
      await page.waitForFunction(() => window.releaseSave !== undefined);
      await page.getByRole('link', { name: 'Help and FAQs' }).click();
      await editor.waitFor({ state: 'detached' });
      await site.saveElsewhere('Replacement B', 'Create document');
      await page.goBack();
      await site.ready();
      assert.equal(await editor.inputValue(), 'Replacement B');
      await site.saved();
      await page.evaluate(() => window.releaseSave());
      await site.says('A newer revision exists.');
      assert.equal(await editor.inputValue(), 'First A');
      assert.equal((await storedDraft(site))?.body, 'First A');
    });

    await scenario('a delayed HTTP 409 first save stays recoverable after editing and undoing a competing creation', async site => {
      const { page, editor } = site;
      await editor.fill('First A');
      await page.evaluate(() => {
        const send = window.fetch;
        window.fetch = async (...args) => {
          const url = typeof args[0] === 'string' ? args[0] : args[0].url;
          if (new URL(url, location.href).search.startsWith('?/save')) {
            window.fetch = send;
            await new Promise(resolve => { window.releaseSave = resolve; });
          }
          return send(...args);
        };
      });
      await site.button('Create document').click();
      await page.waitForFunction(() => window.releaseSave !== undefined);
      await page.getByRole('link', { name: 'Help and FAQs' }).click();
      await editor.waitFor({ state: 'detached' });
      await site.saveElsewhere('Replacement B', 'Create document');
      await page.goBack();
      await site.ready();
      await editor.fill('Edited B');
      await editor.fill('Replacement B');
      await page.evaluate(() => window.releaseSave());
      await site.says('A newer revision exists.');
      assert.equal(await editor.inputValue(), 'First A');
      assert.equal((await storedDraft(site))?.body, 'First A');
      await page.reload();
      await site.ready();
      await site.says('A newer revision exists.');
      assert.equal(await editor.inputValue(), 'First A');
    });

    await scenario('editing B before a delayed HTTP 409 first save arrives keeps B savable', async site => {
      const { page, editor } = site;
      await editor.fill('First A');
      await page.evaluate(() => {
        const send = window.fetch;
        window.fetch = async (...args) => {
          const url = typeof args[0] === 'string' ? args[0] : args[0].url;
          if (new URL(url, location.href).search.startsWith('?/save')) {
            window.fetch = send;
            await new Promise(resolve => { window.releaseSave = resolve; });
          }
          return send(...args);
        };
      });
      await site.button('Create document').click();
      await page.waitForFunction(() => window.releaseSave !== undefined);
      await page.getByRole('link', { name: 'Help and FAQs' }).click();
      await editor.waitFor({ state: 'detached' });
      await site.saveElsewhere('Replacement B', 'Create document');
      await page.goBack();
      await site.ready();
      await editor.fill('Edited B');
      const refused = page.waitForResponse(r => isSave(new URL(r.url())));
      await page.evaluate(() => window.releaseSave());
      await refused;
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      assert.equal(await editor.inputValue(), 'Edited B');
      assert.equal((await page.getByRole('alert').textContent()).trim(), '');
      await site.button('Save changes').click();
      await site.saved();
      assert.equal(await editor.inputValue(), 'Edited B');
    });

    for (const create of [true, false]) {
      for (const extra of ['plain', 'edit and undo', 'lose before undo', 'second Help', 'second Help early return', 'second Help deleted', 'second Help deleted new tab', 'second Help deleted new tab tight', 'second Help deleted read-only', 'second Help deleted read-only exact']) {
        if (extra.startsWith('second Help deleted read-only') && !create) continue;
        for (const visit of extra.startsWith('second Help') ? ['Help return'] : ['Help return', 'reload']) {
          await scenario(`a delayed lost acknowledgement after an identical return does not resurface as a false conflict (${create ? 'create' : 'update'}, ${extra}, ${visit})`, async site => {
            const { page, editor } = site;
            if (!create) await site.createDocument();
            await editor.fill(older);
            await site.holdThroughHelp(create ? 'Create document' : 'Save changes');
            if (extra !== 'second Help deleted read-only exact') await site.saveElsewhere(older);
            if (extra === 'second Help deleted new tab tight') await fillExact(page);
            await page.goBack();
            await site.ready();
            await site.saved();
            if (extra === 'edit and undo' || extra === 'lose before undo') {
              await editor.focus();
              await page.keyboard.type('x');
              if (extra === 'lose before undo') {
                await page.evaluate(() => window.loseSave());
                await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
              }
              await page.keyboard.press('Control+z');
              assert.equal(await editor.inputValue(), older);
              await site.saved();
            } else if (extra.startsWith('second Help')) {
              await visitHelp(site);
            }
            if (extra === 'second Help early return' || extra.startsWith('second Help deleted')) {
              const deleted = extra.startsWith('second Help deleted');
              const expected = deleted ? '' : newer;
              if (deleted) await access.deleteDocument();
              else await site.saveElsewhere(newer);
              if (extra.startsWith('second Help deleted new tab')) {
                const [tab] = await Promise.all([
                  site.context.waitForEvent('page'),
                  page.evaluate(() => window.open('/', '_blank'))
                ]);
                try {
                  await tab.waitForLoadState('networkidle');
                  assert.equal(await tab.getByRole('textbox', { name: 'Document Markdown' }).inputValue(), '');
                  assert.equal((await tab.getByRole('alert').textContent()).trim(), '');
                  assert.equal(await tab.evaluate(() => sessionStorage.getItem('editor-pending-save')), null);
                  await site.releaseSuccess();
                  await tab.reload();
                  await tab.waitForLoadState('networkidle');
                  assert.equal(await tab.getByRole('textbox', { name: 'Document Markdown' }).inputValue(), '');
                  assert.equal((await tab.getByRole('alert').textContent()).trim(), '');
                } finally {
                  await tab.close();
                }
                return;
              }
              if (extra.startsWith('second Help deleted read-only')) {
                access.readOnly = true;
                await page.goBack();
                await editor.waitFor();
                await site.ready();
                await site.releaseSuccess();
                await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
                assert.equal(await editor.inputValue(), '');
                assert.equal((await page.getByRole('alert').textContent()).trim(), '');
                assert.equal(await storedDraft(site), null);
                return;
              }
              await page.goBack();
              await editor.waitFor();
              await site.ready();
              assert.equal(await editor.inputValue(), expected);
              assert.equal((await page.getByRole('alert').textContent()).trim(), '');
              assert.equal(await storedDraft(site), null);
              if (expected) await site.saved();
              await page.evaluate(() => window.loseSave());
              await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
              assert.equal(await editor.inputValue(), expected);
              assert.equal((await page.getByRole('alert').textContent()).trim(), '');
              assert.equal(await storedDraft(site), null);
              if (expected) await site.saved();
              return;
            }
            if (extra !== 'lose before undo') await page.evaluate(() => window.loseSave());
            await page.waitForFunction(() => sessionStorage.getItem('editor-pending-save') === null);
            await site.saveElsewhere(newer);
            if (extra === 'second Help') {
              await page.goBack();
              await editor.waitFor();
              await site.ready();
            } else if (visit === 'Help return') {
              await site.throughHelpAndBack();
            } else {
              await page.reload();
              await site.ready();
            }
            await site.saved();
            assert.equal(await editor.inputValue(), newer);
            assert.equal(await storedDraft(site), null);
          });
        }
      }
    }

    await scenario('a delayed first-create acknowledgement does not obscure a replacement read-only document', async site => {
      const { page, editor } = site;
      await editor.fill('First A');
      await site.holdThroughHelp('Create document');
      await access.deleteDocument();
      await site.saveElsewhere('Replacement B', 'Create document');
      access.readOnly = true;
      await page.goBack();
      await site.ready();
      assert.equal(await editor.inputValue(), 'Replacement B');
      await site.saved();
      await site.releaseSuccess();
      await page.waitForFunction(() => sessionStorage.getItem('editor-pending-save') === null);
      await site.ready();
      assert.equal(await editor.inputValue(), 'Replacement B');
      await site.saved();
      assert.equal((await page.getByRole('alert').textContent()).trim(), '');
    });

    for (const visit of ['Help return', 'reload']) {
      await scenario(`a settled identical first save does not resurface as a false conflict (${visit})`, async site => {
        const { page, editor } = site;
        await editor.fill(older);
        await site.dropReply();
        await site.button('Create document').click();
        await site.says('The save could not be confirmed.');
        await site.saveElsewhere(older);
        if (visit === 'Help return') await site.throughHelpAndBack();
        else {
          await page.reload();
          await site.ready();
        }
        await site.saved();
        assert.equal(await editor.inputValue(), older);
        assert.equal(await storedDraft(site), null);
        await site.saveElsewhere(newer);
        await page.reload();
        await site.ready();
        await site.saved();
        assert.equal(await editor.inputValue(), newer);
      });
    }

    for (const visit of ['Help return', 'reload']) {
      await scenario(`an interrupted first save with newer typing stays recoverable after an external edit (${visit})`, async site => {
        const { page, editor } = site;
        await editor.fill(older);
        await site.dropReply();
        await site.button('Create document').click();
        await site.says('The save could not be confirmed.');
        await editor.fill(newer);
        await site.saveElsewhere('Other device');
        if (visit === 'Help return') await site.throughHelpAndBack();
        else {
          await page.reload();
          await site.ready();
        }
        assert.equal(await editor.inputValue(), newer);
        await site.says('A newer revision exists.');
        assert.equal((await storedDraft(site))?.body, newer);
      });
    }

    await scenario('a slow reply after more text on the reopened page', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      const release = Promise.withResolvers();
      await site.page.route(isSave, async route => {
        await release.promise;
        await route.continue();
      }, { times: 1 });
      await site.button('Save changes').click();
      await site.throughHelpAndBack();
      await site.says('Your previous save was interrupted.');
      await site.editor.fill(newer);
      const replied = site.page.waitForResponse(reply => isSave(new URL(reply.url())));
      release.resolve();
      await (await replied).finished();
      await site.ready();
      assert.equal(await site.editor.inputValue(), newer);
      await site.page.reload();
      await site.says('Your previous save was interrupted.');
      assert.equal(await site.editor.inputValue(), newer);
      await site.button('Retry save').click();
      await site.saved();
    });

    async function openRestore(site, fromHelp = false) {
      await site.createDocument();
      await site.editor.fill(older);
      await site.button('Save changes').click();
      await site.saved();
      if (fromHelp) {
        await site.page.goto(origin + '/support');
        await site.page.getByRole('banner').getByRole('link').click();
        await site.ready();
      } else await site.open();
      await site.page.getByRole('link', { name: 'Version history' }).click();
      await site.page.waitForURL(url => url.pathname === '/versions');
      await site.page.getByRole('banner').getByRole('link').click();
      await site.page.waitForURL(origin + '/');
      await site.editor.fill(newer);
      await site.page.goBack();
      const select = site.page.locator('select[name="restore"]');
      await select.selectOption({ index: 1 });
      return select;
    }

    await scenario('restore timing from a direct Help visit', async site => {
      const select = await openRestore(site, true);
      await select.evaluate(field => field.form.submit());
      await site.editor.waitFor();
      await site.ready();
      assert.equal(await site.editor.inputValue(), 'First version');
    });

    await scenario('restore timing while Help is loading', async site => {
      const select = await openRestore(site);
      const { page } = site;
      const held = Promise.withResolvers();
      const release = Promise.withResolvers();
      const modules = '**/_app/immutable/nodes/*.js';
      const load = Promise.withResolvers();
      access.beforePut = () => {
        held.resolve();
        return release.promise;
      };
      try {
        const response = page.waitForResponse(r => r.url().includes('?/restore'));
        await select.evaluate(field => field.form.requestSubmit());
        await held.promise;
        await page.route(modules, async route => {
          await load.promise;
          await route.continue();
        });
        await Promise.all([
          page.waitForRequest(modules, { timeout: 5000 }),
          page.getByRole('link', { name: 'Help and FAQs' }).click()
        ]);
        release.resolve();
        assert.equal((await response).status(), 200);
        await page.waitForFunction(() => !document.querySelector('button[disabled]'));
        load.resolve();
        await page.waitForURL(origin + '/support', { timeout: 5000 });
        await site.ready();
        assert.equal(page.url(), origin + '/support');
      } finally {
        release.resolve();
        load.resolve();
        access.beforePut = undefined;
      }
    });

    for (const path of ['late', 'lost', 'second visit', 'second visit then lost', 'repeat']) {
      await scenario(`restore timing after typing during a native response (${path})`, async site => {
        const select = await openRestore(site);
        const { page } = site;
        const committed = Promise.withResolvers();
        const release = Promise.withResolvers();
        access.beforeRestoreRedirect = () => {
          committed.resolve();
          return release.promise;
        };
        try {
          // Chromium defers locator actions while the native navigation is pending.
          await page.route('**/committed', async route => {
            await committed.promise;
            await route.fulfill({ status: 204 });
          });
          await page.route('**/typed', route => route.fulfill({ status: 204 }));
          const typed = page.waitForRequest('**/typed');
          const retry = path === 'repeat' && page.waitForResponse(r => r.url().includes('?/restore') && !r.request().isNavigationRequest());
          await select.evaluate((field, path) => {
            const until = condition => new Promise(resolve => {
              const check = () => condition() ? resolve() : requestAnimationFrame(check);
              check();
            });
            field.form.submit();
            fetch('/committed').then(async () => {
              if (path === 'repeat') {
                field.form.requestSubmit();
                await until(() => !field.isConnected);
              }
              const revisit = path.startsWith('second visit');
              const banner = () => document.querySelector('header a');
              (revisit ? document.querySelector('a[href^="/?document="]') : banner()).click();
              await until(() => document.querySelector('textarea'));
              const editor = document.querySelector('textarea');
              editor.value = 'Later edits';
              editor.dispatchEvent(new Event('input', { bubbles: true }));
              if (revisit) {
                banner().click();
                await until(() => !location.search);
              }
              fetch('/typed');
            });
          }, path);
          await typed;
          if (retry) assert.equal((await retry).status(), 409);
          if (path.endsWith('lost')) {
            await site.open();
          } else {
            const redirected = page.waitForURL(url => url.searchParams.has('restored'), { timeout: 5000 });
            release.resolve();
            await redirected;
          }
          await site.ready();
          assert.equal(await site.editor.inputValue(), 'Later edits');
        } finally {
          release.resolve();
          access.beforeRestoreRedirect = undefined;
        }
      });
    }

    await scenario('restore after Back from an unsaved editor', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await site.button('Save changes').click();
      await site.saved();
      await site.open();
      // Put history behind the editor in the tab's browser history.
      await site.page.getByRole('link', { name: 'Version history' }).click();
      await site.page.waitForURL(url => url.pathname === '/versions');
      await site.page.getByRole('banner').getByRole('link').click();
      await site.page.waitForURL(origin + '/');
      await site.editor.waitFor();
      await site.ready();
      await site.editor.fill(newer);
      await site.page.goBack();
      await site.page.locator('select[name="restore"]').waitFor();
      const version = await site.page.locator('select[name="restore"] option').nth(1).getAttribute('value');
      await site.page.locator('select[name="restore"]').selectOption(version);
      await site.button('Restore as a new save').click();
      await site.editor.waitFor();
      await site.ready();
      assert.equal(await site.editor.inputValue(), 'First version');
    });

    for (const laterSave of [false, true]) {
      await scenario(`native restore after Back ${laterSave ? 'followed by another save' : 'from an unsaved editor'}`, async site => {
        await site.createDocument();
        await site.editor.fill(older);
        await site.button('Save changes').click();
        await site.saved();
        await site.open();
        // Put history behind the editor in the tab's browser history.
        await site.page.getByRole('link', { name: 'Version history' }).click();
        await site.page.waitForURL(url => url.pathname === '/versions');
        await site.page.getByRole('banner').getByRole('link').click();
        await site.page.waitForURL(origin + '/');
        await site.editor.waitFor();
        await site.ready();
        await site.editor.fill(newer);
        await site.page.goBack();
        await site.page.locator('select[name="restore"]').waitFor();
        const version = await site.page.locator('select[name="restore"] option').nth(1).getAttribute('value');
        await site.page.locator('select[name="restore"]').selectOption(version);
        assert.equal(await site.page.evaluate(() => JSON.parse(sessionStorage.getItem('editor-pending-save')).body), newer);
        // The restore committed, but another device saves before this tab follows the redirect.
        if (laterSave) access.beforeRestoreRedirect = () => site.saveElsewhere('Saved on another device');
        try {
          await Promise.all([
            site.page.waitForEvent('load'),
            site.page.locator('form[action^="/versions?/restore"]').evaluate(form => form.submit())
          ]);
        } finally {
          access.beforeRestoreRedirect = undefined;
        }
        await site.editor.waitFor();
        await site.ready();
        assert.equal(await site.editor.inputValue(), laterSave ? 'Saved on another device' : 'First version');
        assert.equal(await site.page.evaluate(() => sessionStorage.getItem('editor-pending-save')), null);
      });
    }

    await scenario('native restore after Back and an intervening save', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await site.button('Save changes').click();
      await site.saved();
      await site.open();
      // Put history behind the editor in the tab's browser history.
      await site.page.getByRole('link', { name: 'Version history' }).click();
      await site.page.waitForURL(url => url.pathname === '/versions');
      await site.page.getByRole('banner').getByRole('link').click();
      await site.page.waitForURL(origin + '/');
      await site.editor.waitFor();
      await site.ready();
      await site.editor.fill(newer);
      await site.saveElsewhere('An intervening save');
      await site.page.goBack();
      await site.page.locator('select[name="restore"]').waitFor();
      const version = await site.page.locator('select[name="restore"] option').last().getAttribute('value');
      await site.page.locator('select[name="restore"]').selectOption(version);
      assert.equal(await site.page.evaluate(() => JSON.parse(sessionStorage.getItem('editor-pending-save')).body), newer);
      await Promise.all([
        site.page.waitForEvent('load'),
        site.page.locator('form[action^="/versions?/restore"]').evaluate(form => form.submit())
      ]);
      await site.editor.waitFor();
      await site.ready();
      assert.equal(await site.editor.inputValue(), 'First version');
    });

    for (const leave of [false, true]) {
      await scenario(`a restore submitted twice with ${leave ? 'navigation away' : 'the history page open'}`, async site => {
        await site.createDocument();
        await site.editor.fill(older);
        await site.button('Save changes').click();
        await site.saved();
        await site.open();
        await site.page.getByRole('link', { name: 'Version history' }).click();
        if (leave) {
          await site.page.waitForURL(url => url.pathname === '/versions');
          await site.page.getByRole('banner').getByRole('link').click();
          await site.page.waitForURL(origin + '/');
          await site.editor.waitFor();
          await site.ready();
          await site.editor.fill(newer);
          await site.page.goBack();
        }
        const select = site.page.locator('select[name="restore"]');
        const version = await select.locator('option').nth(1).getAttribute('value');
        await select.selectOption(version);
        let requests = 0;
        const isRestore = request => request.method() === 'POST' && new URL(request.url()).search.startsWith('?/restore');
        site.page.on('request', request => { if (isRestore(request)) requests++; });
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();
        access.beforePut = () => {
          started.resolve();
          return release.promise;
        };
        try {
          const response = site.page.waitForResponse(item => isRestore(item.request()));
          await select.evaluate(field => {
            field.form.requestSubmit();
            field.form.requestSubmit();
          });
          await started.promise;
          if (leave) {
            await site.page.getByRole('link', { name: 'Help and FAQs' }).click();
            await site.page.waitForURL(origin + '/support');
          }
          release.resolve();
          assert.equal((await response).status(), 200);
          if (!leave) await site.page.waitForURL(url => url.pathname === '/' && url.searchParams.has('document'));
          await site.ready();
          assert.equal(requests, 1, 'Only one restore reaches the server');
          if (leave) {
            assert.equal(site.page.url(), origin + '/support', 'The late response leaves navigation alone');
            await site.open();
          }
          assert.equal(await site.editor.inputValue(), 'First version');
        } finally {
          release.resolve();
          access.beforePut = undefined;
        }
      });
    }
  }, { versionHistory: true });
});
