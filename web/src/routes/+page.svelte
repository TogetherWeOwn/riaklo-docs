<script module lang="ts">
  // Only the browser submits. This counter spans editor visits in the same tab, so even two
  // retries that couldn't replace the same stored copy have distinct owners.
  let latestSubmission = 0;
</script>

<script lang="ts">
  import { applyAction, deserialize } from '$app/forms';
  import { afterNavigate, beforeNavigate, onNavigate } from '$app/navigation';
  import { nativeSave, captureSubmission, setDeadline, setHide, nativeDeadline, clearNative, draftDeadline, forgetPendingSave, readPendingSave, rememberPendingSave, type SaveAttempt } from '#lib/pending-save.ts';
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
  const uuid = () => crypto.randomUUID();
  const doc = typeof document !== 'undefined' && document;
  let saveId = $state.raw<string>((doc && doc.querySelector<HTMLInputElement>('[name=save]')?.value) || uuid());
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
  function remember(body = draftBody, expected?: string, after?: string) {
    deadline ??= draftDeadline();
    const scope = form?.message ? form.scope : data.draftScope;
    return rememberPendingSave(scope, { revision, target, sent, unavailable, body, after }, deadline, expected);
  }

  function edit(body: string) {
    if (body === draftBody) return;
    draft = { data, body };
    deadline = setDeadline(draftDeadline());
    if (sent.length || nativeSave === saveId) remember(body);
  }

  // The server-rendered editor already accepts input while scripts load.
  const initial = doc && doc.querySelector<HTMLTextAreaElement>('#text');
  let preHydrated = false;
  if (initial && initial.name === field('body') && initial.value !== initial.defaultValue) {
    preHydrated = true;
    edit(initial.value);
  }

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

  setHide(() => {
    if (preHydrated && editor && canEdit && edited && !sent.length && !nativeSave && deadline) remember(draftBody, undefined, saveId);
  });

  afterNavigate(() => {
    // These belong to the page before this one. The new page has its own saved document and revision.
    saveRequestError = attempt = inFlight = undefined;
    const local = draft?.data === data;
    if (!local) deadline = setDeadline();
    // While the site is off, the page does not know whose draft it is. The draft waits.
    if (!data.enabled) return;
    const pending = readPendingSave(form ? form.scope : data.draftScope);
    const saved = savedDocument;
    clearNative(saved?.revision);
    const ids = sent;
    if (form?.message) {
      if (!form.scope) return;
      const submitted = form.native && nativeDeadline(form.native);
      if (local) return void remember();
      const sameDoc = pending?.target === target;
      const sameAttempt = !!pending?.sent.some(id => ids.includes(id));
      const keepPending = sameDoc && !sameAttempt && (pending.after ? ids.includes(pending.after)
        : !form.native && !!pending.sent.length && !!saved && form.body === saved.body);
      if ((form.native && !submitted) || keepPending) {
        if (sameDoc) {
          draft = { data, body: pending.body };
          deadline = setDeadline(pending.deadline);
          if (pending.sent.length) attempt = pending;
        } else deadline = setDeadline() || draftDeadline({ expires: 0 });
        return;
      }
      deadline = setDeadline(sameAttempt && pending ? pending.deadline : submitted || draftDeadline());
      remember();
      return;
    }
    if (!pending) return;
    if (saved?.body === pending.body) {
      // The save is confirmed, as if its reply had arrived. Text typed from here on is an ordinary edit.
      confirmed = { data, document: saved };
      forgetPendingSave();
      return;
    }
    attempt = pending;
    if (!local) {
      draft = { data, body: pending.body };
      deadline = setDeadline(pending.deadline);
    } else if (pending.sent.length && canEdit) remember();
    // Nothing was sent, so this is only typed text and the page holds it again. While the member cannot edit, the stored
    // draft stays, because that may change soon.
    if (memberCanEdit && !pending.sent.length && !pending.unavailable) return forgetPendingSave();
    const gone = pending.unavailable || (pending.target && pending.target !== saved?.id);
    const retry = [pending.revision, ...pending.sent].includes(saved?.revision ?? '');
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
    deadline = setDeadline();
    forgetPendingSave();
  }

  // Reopen compares an interrupted save with the saved document. Its own link then discards it.
  function reopen() {
    if (!saveError?.retrySave || saveRequestError?.recovered) discard();
  }

  async function submitSave(event: SubmitEvent) {
    event.preventDefault();
    if (saving || !canEdit) return;
    const node = event.currentTarget as HTMLFormElement;
    const formData = new FormData(node);
    const body = String(formData.get(field('body')) ?? '').replaceAll('\r\n', '\n');
    const submittedData = data;
    preHydrated = false;
    formData.set('confirmation', 'inline');
    attempt = {
      revision: String(formData.get('revision') ?? ''),
      target,
      sent: [...new Set([...formData.getAll('sent'), formData.get('save')].map(String))]
    };
    const submission = ++latestSubmission;
    const pending = { entry: remember(body) };
    saveId = uuid();
    saveRequestError = undefined;
    inFlight = pending;
    const resultDoc = document;
    try {
      const response = await fetch(node.action, {
        method: 'POST',
        headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
        cache: 'no-store',
        body: new URLSearchParams(formData as unknown as URLSearchParams)
      });
      const text = await response.text();
      let parsed: ReturnType<typeof deserialize> | undefined;
      try {
        parsed = text === '' && !response.ok ? undefined : deserialize(text);
      } catch (cause) {
        if (response.ok && !response.redirected) throw cause;
      }
      let result: ReturnType<typeof deserialize>;
      if (parsed?.type === 'success' || parsed?.type === 'failure' || parsed?.type === 'redirect' || parsed?.type === 'error') {
        result = parsed;
        if (result.type === 'error' || result.type === 'failure') result.status = response.status;
      } else if (response.redirected) {
        result = { type: 'redirect', status: 303, location: response.url };
      } else if (response.ok) {
        throw new Error('Unexpected response');
      } else {
        const plain = parsed && typeof parsed === 'object' && 'message' in parsed
          && typeof (parsed as { message: unknown }).message === 'string';
        result = plain
          ? { type: 'error', status: response.status, error: parsed as unknown as App.Error }
          : { type: 'error', status: undefined, error: undefined as unknown as App.Error };
      }
      // Only retire this submission's exact entry, including the sign-in, save IDs and text.
      const head = result.type === 'success' && result.data?.savedHead as Omit<Document, 'body'>;
      const switched = result.type === 'failure' && result.data?.switched === true;
      if ((head || switched) && pending.entry && submission === latestSubmission) forgetPendingSave(pending.entry);
      // A later page owns its own editor, including any save in progress.
      if (!editor || data !== submittedData) return;
      if (result.type === 'error') {
        const requestId = result.error?.requestId;
        const retry = !requestId || (result.status !== undefined && result.status >= 500);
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
        draft = attempt = undefined;
        deadline = setDeadline();
      }
      const focused = resultDoc.activeElement;
      await applyAction(result);
      if (!editor || data !== submittedData) return;
      // The answer now says what the save was aimed at and why it was refused.
      if (result.type === 'failure') {
        attempt = undefined;
        remember(draftBody, pending.entry);
      }
      const focus = { preventScroll: true };
      if (head && focused instanceof HTMLElement && focused.isConnected
        && resultDoc.activeElement === resultDoc.body) focused.focus(focus);
      // The save button is gone, and copying the text comes next.
      if (unavailable) editor?.focus(focus);
    } catch {
      if (!editor || data !== submittedData) return;
      saveRequestError = { retrySave: true, message: 'The save could not be confirmed. Retry or reopen.' };
    } finally {
      if (data === submittedData) inFlight = undefined;
    }
  }
  const docQuery = (id?: string) => (id ? '&document=' + id : '');
  const exportHref = (format: string) => '/export?format=' + format + docQuery(savedDocument?.id);
  const documentAction = (action: string, id?: string) => '/?/' + action + docQuery(id);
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
      <form method="POST" action={documentAction('save', target)} aria-labelledby="doc" data-draft-scope={data.draftScope} onsubmit={submitSave}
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
