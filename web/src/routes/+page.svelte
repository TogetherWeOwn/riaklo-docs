<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import { afterNavigate, beforeNavigate } from '$app/navigation';
  import { forgetPendingSave, readPendingSave, rememberPendingSave } from '#lib/pending-save.ts';
  import type { Document } from '#lib/server/document.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let confirmed = $state.raw<{ data: PageProps['data']; document: Document }>();
  const deniedSave = $derived(form?.deniedSave);
  const signedIn = $derived(deniedSave?.signedIn ?? data.signedIn);
  let saveRequestError = $state<{ message: string; requestId?: string; retry: boolean; recovered?: boolean; unavailable?: boolean }>();
  const unavailable = $derived(saveRequestError ? saveRequestError.unavailable : form?.unavailable);
  const memberCanEdit = $derived(!deniedSave && data.canEdit);
  const canEdit = $derived(memberCanEdit && !unavailable);
  const canExport = $derived(deniedSave?.canExport ?? data.canExport);
  const savedDocument = $derived(deniedSave || unavailable ? null : confirmed?.data === data ? confirmed.document : data.document);
  let draft = $state.raw<{ data: PageProps['data']; body: string }>();
  let recoveredRevision = $state<string>();
  let editor = $state.raw<HTMLTextAreaElement>();
  let saving = $state(false);
  let saveId = $state<string>(crypto.randomUUID());
  // Include the account key so the browser does not restore one account's typed text into another's page.
  const bodyField = $derived(data.account ? `body-${data.account}` : 'body');
  const importField = $derived(data.account ? `file-${data.account}` : 'file');
  // The saves sent since the last confirmed one. A lost reply can leave any of them as the saved document.
  let sent = $derived(form?.sent ?? []);
  const draftBody = $derived(draft?.data === data ? draft.body : form?.body ?? savedDocument?.body ?? '');
  const edited = $derived(draftBody !== (savedDocument?.body ?? ''));
  const revision = $derived(recoveredRevision ?? form?.revision ?? savedDocument?.revision ?? '');
  const saveError = $derived(saveRequestError?.message ?? form?.message);
  const retrySave = $derived(saveRequestError?.retry ?? form?.retrySave);
  const saveErrorId = $derived(saveRequestError ? saveRequestError.requestId ?? data.requestId : form?.requestId);
  const saveStatus = $derived(saving ? 'Saving…' : saveError ? '' : edited ? 'Unsaved changes' : savedDocument ? 'Saved' : '');

  // Links inside the app replace this page without a reload, so the browser cannot bring typed text back.
  beforeNavigate(({ willUnload }) => {
    if (edited && !willUnload) rememberPendingSave(data.draftScope, { revision, body: draftBody, sent, unavailable });
  });

  afterNavigate(() => {
    // These belong to the page before this one. The new page has its own saved document and revision.
    saveRequestError = undefined;
    recoveredRevision = undefined;
    // A page that answers a refused save already shows the text it was sent, which can be newer than the stored draft.
    const pending = readPendingSave(memberCanEdit || !form ? data.draftScope : undefined);
    if (!pending) return;
    sent = pending.sent ?? [];
    if (savedDocument?.body === pending.body) {
      forgetPendingSave();
      return;
    }
    draft = { data, body: pending.body };
    recoveredRevision = pending.revision;
    // The member may be able to edit again soon, so the stored draft stays until then.
    if (!memberCanEdit) {
      saveRequestError = { retry: false, message: 'You cannot save right now. Copy your draft to keep your changes.' };
      return;
    }
    // Nothing was sent, so this is only typed text and the page holds it again.
    if (!sent.length) return forgetPendingSave();
    if (pending.unavailable || (!savedDocument && pending.revision)) {
      saveRequestError = {
        retry: false,
        unavailable: true,
        message: 'This document is no longer available. Copy your draft to keep your changes.'
      };
      return;
    }
    const retry = [pending.revision, ...sent].includes(savedDocument?.revision ?? '');
    saveRequestError = {
      retry,
      recovered: true,
      message: retry ? 'Your previous save was interrupted. Retry to save your draft. Reopening the saved document discards it.'
        : 'A newer revision exists. Copy your draft, then reopen the saved document and retry.'
    };
  });

  // The connection can still be down, so text without a confirmed save goes along to the reopened page.
  // That page compares it with the saved document. Its own link then discards it.
  function reopen() {
    if (retrySave && !saveRequestError?.recovered) {
      rememberPendingSave(data.draftScope, { revision, body: draftBody, sent });
    } else forgetPendingSave();
  }

  const save: SubmitFunction = ({ formData, cancel }) => {
    if (saving || !canEdit) return cancel();
    const body = String(formData.get(bodyField) ?? '').replaceAll('\r\n', '\n');
    const submittedData = data;
    formData.set('confirmation', 'inline');
    sent = [...new Set([...formData.getAll('sent'), formData.get('save')].map(String))];
    rememberPendingSave(data.draftScope, { revision: String(formData.get('revision') ?? ''), body, sent });
    saveId = crypto.randomUUID();
    saveRequestError = undefined;
    saving = true;
    return async ({ result, update }) => {
      try {
        if (result.type === 'error') {
          const requestId = result.error?.requestId;
          const retry = result.status === undefined ? !requestId : result.status >= 500;
          saveRequestError = {
            requestId,
            retry,
            message: retry ? 'The save could not be confirmed. Try again or reopen the saved document.'
              : result.error?.message ?? 'The save request was rejected.'
          };
          if (!retry) forgetPendingSave();
          return;
        }
        if (result.type === 'success' && result.data?.savedHead) {
          const { id, revision } = result.data.savedHead as Pick<Document, 'id' | 'revision'>;
          confirmed = { data: submittedData, document: { id, revision, body } };
          draft = undefined;
          recoveredRevision = undefined;
          forgetPendingSave();
        }
        if (result.type === 'failure' && result.data?.unavailable) {
          rememberPendingSave(submittedData.draftScope, { revision: String(result.data.revision), body, sent, unavailable: true });
        }
        const focused = document.activeElement;
        await update({ refreshAll: false, reset: false, navigate: false });
        if (result.type === 'success' && focused instanceof HTMLElement && focused.isConnected
          && document.activeElement === document.body) focused.focus({ preventScroll: true });
        // The save button is gone, and copying the text comes next.
        if (unavailable) editor?.focus({ preventScroll: true });
      } finally {
        saving = false;
      }
    };
  };
  const exportLink = $derived(savedDocument ? `&document=${savedDocument.id}` : '');
</script>

<svelte:head>
  <title>{data.appName}</title>
  {#if !signedIn && data.signinIssuer}
    <link rel="preconnect" href={data.signinIssuer} />
  {/if}
</svelte:head>

<h1 id="editor-heading">Your document</h1>
{#if !data.enabled}
  <p>The editor is currently unavailable. Request ID <code>{data.requestId}</code></p>
{:else}
  {#if !signedIn}
    <form method="POST" action="/auth/start"><button>Sign in</button></form>
  {/if}
  {#if data.readOnlyMessage}<p>{data.readOnlyMessage}</p>{/if}
  {#if signedIn || form?.message}
    <form method="POST" action={savedDocument ? `/?/save&document=${savedDocument.id}` : '/?/save'} aria-labelledby="editor-heading" use:enhance={save}>
      <label for="document">Document Markdown</label>
      <textarea bind:this={editor} id="document" name={bodyField} rows="16" spellcheck="true" readonly={!canEdit || saving}
        bind:value={() => draftBody, (body) => draft = { data, body }}></textarea>
      <input type="hidden" name="save" value={saveId} />
      <input type="hidden" name="account" value={data.account} />
      {#each sent as id (id)}<input type="hidden" name="sent" value={id} />{/each}
      {#key confirmed}
        <!-- Going back restores typed text on a page that opened the latest save. A restored select keeps the page from
          claiming that save: it returns to its old value, or to its first option when the page no longer has that value. -->
        <select name="revision" hidden>
          <option value=""></option>
          <option value={revision} selected></option>
        </select>
        <select name="sent" hidden>
          <option value={saveId} selected></option>
          {#if savedDocument}<option value={savedDocument.revision}></option>{/if}
        </select>
      {/key}
      <p class="feedback" role="status">{saveStatus}</p>
      <p class="feedback" role="alert">{#if saveError}{savedDocument || revision || unavailable ? 'Save failed.' : 'Create document failed.'} {saveError} {saveRequestError && !saveRequestError.requestId ? 'Editor request ID' : 'Request ID'} <code>{saveErrorId}</code>{/if}</p>
      <div class="actions">
        {#if canEdit}<button type="submit" aria-disabled={saving}>{retrySave ? (savedDocument || revision ? 'Retry save' : 'Retry creating document') : savedDocument ? 'Save changes' : 'Create document'}</button>{/if}
        {#if saveError && memberCanEdit}<a href="/" data-sveltekit-reload onclick={reopen}>Reopen saved document</a>{/if}
      </div>
      {#if canExport && (savedDocument || (form?.message && !unavailable))}
        <nav class="actions" aria-label="Export saved document">
          <a href={`/export?format=txt${exportLink}`} download="document.txt">Export text</a>
          <a href={`/export?format=md${exportLink}`} download="document.md">Export Markdown</a>
          <a href={`/export?format=html${exportLink}`} download="document.html">Export HTML</a>
        </nav>
      {/if}
    </form>
  {/if}
  {#if canEdit}
    <form method="POST" enctype="multipart/form-data"
      action={savedDocument ? `/?/import&document=${savedDocument.id}` : '/?/import'}>
      <label for="import-file">Markdown or HTML file (up to 1 MB)</label>
      {#key importField}
        <input id="import-file" name={importField} type="file" aria-describedby="import-format-help" accept=".md,.markdown,.htm,.html" required />
      {/key}
      <p id="import-format-help">HTML imports keep text, links, lists, and basic formatting. Markdown imports display raw HTML as text.</p>
      <input type="hidden" name="revision" value={savedDocument?.revision ?? ''} />
      <input type="hidden" name="account" value={data.account} />
      <button type="submit" disabled={saving || edited || !!saveError}>
        {savedDocument ? 'Replace with imported file' : 'Import document'}
      </button>
      {#if edited || saveError}<p>Save your changes or reopen the saved document before importing.</p>{/if}
    </form>
  {/if}
  {#if data.deletion === 'requested'}
    <p role="status">Deletion was requested and may take a few minutes.</p>
  {:else if data.deletion === 'complete'}
    <p role="status">Saved document deleted.</p>
  {/if}
  {#if savedDocument && data.canViewVersions && !edited && !saving && !saveError}
    <p><a href={`/versions?document=${savedDocument.id}`}>Version history</a></p>
  {/if}
  {#if savedDocument && canEdit && data.canDelete && !saving}
    <details>
      <summary>Delete saved document</summary>
      <form method="POST" action={`/?/delete&document=${savedDocument.id}`} aria-label="Delete saved document">
        <input type="hidden" name="revision" value={savedDocument.revision} />
        <label><input type="checkbox" name="confirm" value="yes" required /> Permanently delete this document and all saved versions.</label>
        <button type="submit">Delete permanently</button>
      </form>
    </details>
  {/if}
  {#if signedIn}
    <form method="POST" action="/auth/signout" onsubmit={forgetPendingSave}><button>Sign out</button></form>
  {/if}
{/if}

<style>
  textarea {
    display: block;
    box-sizing: border-box;
    inline-size: 100%;
    padding: var(--suite-space-2);
    resize: vertical;
    font: inherit;
    color: inherit;
    background: var(--suite-color-surface);
    border: 1px solid var(--suite-color-control-border);
    border-radius: 0.35rem;
  }

  label { display: block; margin-block-end: 0.25rem; }
  input[type='file'] { max-inline-size: 100%; }
  button { font: inherit; padding-inline: var(--suite-space-2); cursor: pointer; }
  button[aria-disabled='true'] { cursor: progress; }
  button, .actions a { min-block-size: 3rem; }
  .actions a { display: inline-flex; align-items: center; }
  .actions { display: flex; flex-wrap: wrap; gap: var(--suite-space-2); margin-block: var(--suite-space-2); }
  .actions:empty, .feedback:empty { margin: 0; }
</style>
