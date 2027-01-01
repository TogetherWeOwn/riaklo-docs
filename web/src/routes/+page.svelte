<script module lang="ts">
  // Only the browser submits. This counter spans editor visits in the same tab, so even two
  // retries that couldn't replace the same stored copy have distinct owners.
  let latestSubmission = 0;
</script>

<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import { afterNavigate, beforeNavigate, onNavigate } from '$app/navigation';
  import { nativeSave, captureSubmission, editDeadline, nativeDeadline, draftDeadline, forgetPendingSave, readPendingSave, rememberPendingSave, type SaveAttempt } from '#lib/pending-save.ts';
  import type { Document } from '#lib/server/document.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let confirmed = $state.raw<{ data: PageProps['data']; document: Document }>();
  const deniedSave = $derived(form?.deniedSave);
  const signedIn = $derived(deniedSave?.signedIn ?? data.signedIn);
  let saveRequestError = $state.raw<{ message: string; requestId?: string; retrySave: boolean; recovered?: boolean }>();
  // The save this page sent or recovered. Without one, the page can itself be the answer to a refused save.
  let attempt = $state.raw<SaveAttempt>();
  const current = $derived<Partial<SaveAttempt>>(attempt ?? form ?? {});
  const unavailable = $derived(current.unavailable);
  const memberCanEdit = $derived(!deniedSave && data.canEdit);
  const canEdit = $derived(memberCanEdit && !unavailable);
  const savedDocument = $derived(deniedSave || unavailable ? null : confirmed?.data === data ? confirmed.document : data.document);
  let draft = $state.raw<{ data: PageProps['data']; body: string }>();
  let editor = $state.raw<HTMLTextAreaElement>();
  let inFlight = $state.raw<{ entry: string | undefined }>();
  const saving = $derived(!!inFlight);
  let saveId = $state.raw<string>(crypto.randomUUID());
  // Include the account key so the browser does not restore one account's typed text into another's page.
  function field(name: string) {
    return data.account ? `${name}-${data.account}` : name;
  }
  const sent = $derived(current.sent ?? []);
  const draftBody = $derived(draft?.data === data ? draft.body : form?.body ?? savedDocument?.body ?? '');
  const edited = $derived(draftBody !== (savedDocument?.body ?? ''));
  const revision = $derived(current.revision ?? savedDocument?.revision ?? '');
  const target = $derived(current.target || savedDocument?.id || '');
  const firstSave = $derived(!target && !revision);
  const saveError = $derived(saveRequestError ?? (form?.message ? form : undefined));

  // The text outlives its stored copy. Only a change to the text starts another lifetime.
  let deadline: ReturnType<typeof draftDeadline> | undefined;
  function remember(body = draftBody, expected?: string) {
    deadline ??= draftDeadline();
    return rememberPendingSave(form?.scope ?? data.draftScope, { revision, target, sent, unavailable, body }, deadline, expected);
  }

  function edit(body: string) {
    if (body === draftBody) return;
    draft = { data, body };
    deadline = editDeadline();
    if (sent.length || nativeSave === saveId) remember(body);
  }

  // The server-rendered editor already accepts input while scripts load.
  const initial = typeof document !== 'undefined' && document.querySelector<HTMLTextAreaElement>('#text');
  if (initial && initial.name === field('body') && initial.value !== initial.defaultValue) edit(initial.value);

  // Retry failed storage writes even on reload.
  function retryWrite() {
    if (canEdit && deadline?.fallback) {
      const entry = remember();
      if (inFlight && entry) inFlight.entry = entry;
    }
  }
  beforeNavigate(retryWrite);

  // Capture unsent text only when the next route is ready. Loading Help can take several keystrokes.
  onNavigate(() => {
    if (sent.length) retryWrite();
    else if (canEdit && edited) remember();
  });

  afterNavigate(() => {
    // These belong to the page before this one. The new page has its own saved document and revision.
    saveRequestError = undefined;
    attempt = undefined;
    if (draft?.data !== data) deadline = undefined;
    inFlight = undefined;
    // While the site is off, the page does not know whose draft it is. The draft waits.
    if (!data.enabled) return;
    const pending = readPendingSave(form ? form.scope : data.draftScope);
    if (form?.message) {
      if (!form.scope) return;
      const submitted = form.native && nativeDeadline(form.native);
      if (form.native && !submitted) {
        deadline = draftDeadline({ expires: 0 });
        if (pending && pending.target === target) {
          draft = { data, body: pending.body };
          deadline = pending.deadline;
        }
        return;
      }
      deadline = pending?.sent.some(id => sent.includes(id)) ? pending.deadline : submitted || draftDeadline();
      remember();
      return;
    }
    if (!pending) return;
    if (savedDocument?.body === pending.body) {
      // The save is confirmed, as if its reply had arrived. Text typed from here on is an ordinary edit.
      confirmed = { data, document: savedDocument };
      forgetPendingSave();
      return;
    }
    draft = { data, body: pending.body };
    deadline = pending.deadline;
    attempt = pending;
    // Nothing was sent, so this is only typed text and the page holds it again. While the member cannot edit, the stored
    // draft stays, because that may change soon.
    if (memberCanEdit && !sent.length && !pending.unavailable) return forgetPendingSave();
    const gone = pending.unavailable || (pending.target && pending.target !== savedDocument?.id);
    const retry = [pending.revision, ...sent].includes(savedDocument?.revision ?? '');
    const copy = 'Copy your draft to keep your changes.';
    if (gone) attempt = { ...pending, unavailable: true };
    saveRequestError = {
      retrySave: retry,
      recovered: true,
      message: !memberCanEdit ? `You cannot save right now. ${copy}`
        : gone ? `This document is no longer available. ${copy}`
        : retry ? 'Your previous save was interrupted. Retry to save. Reopening discards your draft.'
        : 'A newer revision exists. Copy your draft, then reopen and retry.'
    };
  });

  function discard() {
    deadline = undefined;
    forgetPendingSave();
  }

  // Reopen compares an interrupted save with the saved document. Its own link then discards it.
  function reopen() {
    if (!saveError?.retrySave || saveRequestError?.recovered) discard();
  }

  const save: SubmitFunction = ({ formData, cancel }) => {
    if (saving || !canEdit) return cancel();
    const body = String(formData.get(field('body')) ?? '').replaceAll('\r\n', '\n');
    const submittedData = data;
    formData.set('confirmation', 'inline');
    attempt = {
      revision: String(formData.get('revision') ?? ''),
      target,
      sent: [...new Set([...formData.getAll('sent'), formData.get('save')].map(String))]
    };
    const submission = ++latestSubmission;
    const pending = { entry: remember(body) };
    saveId = crypto.randomUUID();
    saveRequestError = undefined;
    inFlight = pending;
    return async ({ result, update }) => {
      // Only retire this submission's exact entry, including the sign-in, save IDs and text.
      const head = result.type === 'success' && result.data?.savedHead as Omit<Document, 'body'>;
      if (head && pending.entry && submission === latestSubmission) forgetPendingSave(pending.entry);
      // A later page owns its own editor, including any save in progress.
      if (!editor || data !== submittedData) return;
      try {
        if (result.type === 'error') {
          const requestId = result.error?.requestId;
          const retry = result.status === undefined ? !requestId : result.status >= 500;
          saveRequestError = {
            requestId,
            retrySave: retry,
            message: retry ? 'The save could not be confirmed. Retry or reopen.'
              : result.error?.message ?? 'The save request was rejected.'
          };
          return;
        }
        if (head) {
          confirmed = { data, document: { ...head, body } };
          draft = undefined;
          attempt = undefined;
          deadline = undefined;
        }
        const focused = document.activeElement;
        await update({ refreshAll: false, reset: false, navigate: false });
        if (!editor || data !== submittedData) return;
        // The answer now says what the save was aimed at and why it was refused.
        if (result.type === 'failure') {
          attempt = undefined;
          remember(draftBody, pending.entry);
        }
        if (head && focused instanceof HTMLElement && focused.isConnected
          && document.activeElement === document.body) focused.focus({ preventScroll: true });
        // The save button is gone, and copying the text comes next.
        if (unavailable) editor?.focus({ preventScroll: true });
      } finally {
        if (data === submittedData) inFlight = undefined;
      }
    };
  };
  function exportHref(format: string) {
    return '/export?format=' + format + (savedDocument ? '&document=' + savedDocument.id : '');
  }

  function documentAction(action: string, id?: string) {
    return '/?/' + action + (id ? '&document=' + id : '');
  }
</script>

<svelte:head>
  <title>{data.appName}</title>
  {#if !signedIn && data.signinIssuer}
    <link rel="preconnect" href={data.signinIssuer} />
  {/if}
</svelte:head>

<div class="editor">
  <h1 id="doc">Your document</h1>
  {#if !data.enabled}
    <p>The editor is currently unavailable. Request ID <code>{data.requestId}</code></p>
  {:else}
    {#if !signedIn}
      <form method="POST" action="/auth/start"><button>Sign in</button></form>
    {/if}
    {#if data.readOnlyMessage}<p>{data.readOnlyMessage}</p>{/if}
    {#if signedIn || form?.message}
      <form method="POST" action={documentAction('save', target)} aria-labelledby="doc" {@attach node => enhance(node, save).destroy}
        onformdata={({ formData }) => deadline && captureSubmission(formData, deadline)}>
        <label for="text">Document Markdown</label>
        <textarea bind:this={editor} id="text" name={field('body')} rows="16" spellcheck="true" readonly={!canEdit || saving}
          value={draftBody} oninput={event => edit(event.currentTarget.value)}></textarea>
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
        <p role="status">{saving ? 'Saving…' : saveError ? '' : edited ? 'Unsaved changes' : savedDocument ? 'Saved' : ''}</p>
        <p role="alert">
          {#if saveError}
            {firstSave && !unavailable ? 'Create document failed.' : 'Save failed.'} {saveError.message} {saveError.requestId ? 'Request ID' : 'Editor request ID'} <code>{saveError.requestId ?? data.requestId}</code>
          {/if}
        </p>
        <div class="actions">
          {#if canEdit}<button aria-disabled={saving}>{saveError?.retrySave ? (firstSave ? 'Retry creating document' : 'Retry save') : firstSave ? 'Create document' : 'Save changes'}</button>{/if}
          {#if saveError && memberCanEdit}<a href="/" data-sveltekit-reload onclick={reopen}>Reopen saved document</a>{/if}
        </div>
        {#if (deniedSave?.canExport ?? data.canExport) && (savedDocument || (form?.message && !unavailable))}
          <nav class="actions" aria-label="Export saved document">
            <a href={exportHref('txt')} download="document.txt">Export text</a>
            <a href={exportHref('md')} download="document.md">Export Markdown</a>
            <a href={exportHref('html')} download="document.html">Export HTML</a>
          </nav>
        {/if}
      </form>
    {/if}
    {#if canEdit}
      <form method="POST" enctype="multipart/form-data"
        action={documentAction('import', savedDocument?.id)}>
        <label for="import-file">Markdown or HTML file (up to 1 MB)</label>
        {#key data.account}
          <input id="import-file" name={field('file')} type="file" aria-describedby="import-help" accept=".md,.markdown,.htm,.html" required />
        {/key}
        <p id="import-help">HTML imports keep text, links, lists, and basic formatting. Markdown imports display raw HTML as text.</p>
        <input type="hidden" name="revision" value={savedDocument?.revision ?? ''} />
        <input type="hidden" name="account" value={data.account} />
        <button disabled={saving || edited || !!saveError}>
          {savedDocument ? 'Replace with imported file' : 'Import document'}
        </button>
        {#if edited || saveError}<p>Save your changes or reopen the saved document before importing.</p>{/if}
      </form>
    {/if}
    {#if data.deletion === 'requested' || data.deletion === 'complete'}
      <p role="status">{data.deletion === 'requested'
        ? 'Deletion was requested and may take a few minutes.'
        : 'Saved document deleted.'}</p>
    {/if}
    {#if savedDocument && data.canViewVersions && !edited && !saving && !saveError}
      <p><a href={`/versions?document=${savedDocument.id}`}>Version history</a></p>
    {/if}
    {#if savedDocument && canEdit && data.canDelete && !saving}
      <details>
        <summary>Delete saved document</summary>
        <form method="POST" action={documentAction('delete', savedDocument.id)} aria-label="Delete saved document">
          <input type="hidden" name="revision" value={savedDocument.revision} />
          <label><input type="checkbox" name="confirm" value="yes" required /> Permanently delete this document and all saved versions.</label>
          <button>Delete permanently</button>
        </form>
      </details>
    {/if}
    {#if signedIn}
      <form method="POST" action="/auth/signout" onsubmit={discard}><button>Sign out</button></form>
    {/if}
  {/if}
</div>

<style>
  .editor { display: contents; }
  .editor :global(textarea) {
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

  .editor :global(label) { display: block; margin-block-end: 0.25rem; }
  .editor :global(input[type='file']) { max-inline-size: 100%; }
  .editor :global(button) { font: inherit; padding-inline: var(--suite-space-2); cursor: pointer; }
  .editor :global(button[aria-disabled='true']) { cursor: progress; }
  .editor :global(button), .editor :global(.actions a) { min-block-size: 3rem; }
  .editor :global(.actions a) { display: inline-flex; align-items: center; }
  .editor :global(.actions) { display: flex; flex-wrap: wrap; gap: var(--suite-space-2); margin-block: var(--suite-space-2); }
  .editor :global(.actions:empty), .editor :global(p[role]:empty) { margin: 0; }
</style>
