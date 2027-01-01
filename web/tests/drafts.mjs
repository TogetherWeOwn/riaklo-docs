import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withEditorSite } from './editor-site.mjs';

const older = 'Older text';
const newer = 'Newer text';
const isSave = url => url.search.startsWith('?/save');

// The switches that these cases need exist only on the local site.
test('the newest draft survives a refused save and a lost reply', { skip: !!process.env.A11Y_URL }, async t => {
  await withEditorSite(async ({ browser, origin, signInAs, access, ignoreHTTPSErrors }) => {
    let members = 0;
    const scenario = (name, exercise) => t.test(name, async () => {
      const context = await browser.newContext({ ignoreHTTPSErrors });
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
        async saveElsewhere(text) {
          const device = await browser.newContext({ ignoreHTTPSErrors, javaScriptEnabled: false });
          try {
            await signInAs(device, member);
            const other = await device.newPage();
            await other.goto(origin);
            await other.getByRole('textbox', { name: 'Document Markdown' }).fill(text);
            await other.getByRole('button', { name: 'Save changes', exact: true }).click();
            await other.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
            assert.equal(await other.getByRole('textbox', { name: 'Document Markdown' }).inputValue(), text);
          } finally {
            await device.close();
          }
        },
        async createDocument() {
          await editor.fill('First version');
          await button('Create document').click();
          await site.saved();
        },
        // Let the Worker finish under the original sign-in, then hold its reply across a link click.
        async holdSuccess() {
          await site.createDocument();
          await editor.fill(older);
          await page.evaluate(() => {
            const send = window.fetch;
            window.fetch = async (...args) => {
              const response = await send(...args);
              if (new URL(response.url).search.startsWith('?/save')) {
                window.fetch = send;
                window.saveResult = (await response.clone().json()).type;
                await new Promise(resolve => { window.releaseSave = resolve; });
              }
              return response;
            };
          });
          await button('Save changes').click();
          await page.waitForFunction(() => window.releaseSave !== undefined);
          assert.equal(await page.evaluate(() => window.saveResult), 'success');
          await page.getByRole('link', { name: 'Help and FAQs' }).click();
          await editor.waitFor({ state: 'detached' });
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
        for (const limit of ['readOnly', 'documentsOff', 'siteOff', 'closing']) access[limit] = false;
        await context.close();
      }
    });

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

    await scenario('a newer device save arrives before the native confirmation GET', async site => {
      await site.createDocument();
      await site.editor.fill(older);
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
      await site.editor.evaluate((element, value) => { element.value = value; }, newer);
      access.beforeRequest = async url => {
        if (new URL(url, origin).searchParams.has('saved')) await site.saveElsewhere('Other device');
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
      await site.throughHelpAndBack();
      await site.unsaved();
      assert.equal(await site.editor.inputValue(), newer);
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

    async function retryWithFullStorage(site) {
      await site.createDocument();
      await site.editor.fill(older);
      await site.dropSave();
      await site.button('Save changes').click();
      await site.says('The save could not be confirmed.');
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

    await scenario('a late success after the reopened editor retried the same fallback draft', async site => {
      await retryWithFullStorage(site);
      // Hold the first retry before it reaches the network. Only the second retry goes
      // through Playwright's abort handler, even though both target the same URL.
      await site.page.evaluate(() => {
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
      await site.says('Your previous save was interrupted.');
      assert.equal(await site.editor.inputValue(), older);

      // The member submits the recovered text again. Both retries still rely on the same stored copy.
      await site.dropSave();
      await site.button('Retry save').click();
      await site.says('The save could not be confirmed.');
      const replied = site.page.waitForResponse(reply => isSave(new URL(reply.url())));
      await site.page.evaluate(() => window.releaseSave());
      const reply = await replied;
      assert.equal((await reply.json()).type, 'success');
      await site.ready();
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
  });
});
