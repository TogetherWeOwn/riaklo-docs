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
  }, { versionHistory: true });
});
