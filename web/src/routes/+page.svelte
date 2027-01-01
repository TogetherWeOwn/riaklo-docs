<script module lang="ts">
  // Only the browser submits. This identity spans editor visits in the same tab, so even two
  // retries that couldn't replace the same stored copy have distinct owners.
  let latestSubmission: { pending?: string; id: string; seen?: boolean } | undefined;
  let lateSave = $state.raw<{ id: string; revision: string; scope?: string; creating: boolean; previous: string[]; from?: PageProps['data'] }>();
  let lateRecovery = $state.raw<string>();
  let isDirty = false;
  let seenPending: string | undefined;
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import { applyAction, deserialize } from '$app/forms';
  import { afterNavigate, beforeNavigate, onNavigate, preloadData } from '$app/navigation';
  import { isStr, uuid, nativeSave, captureSubmission, setDeadline, setHide, nativeDeadline, clearNative, draftDeadline, canRefresh, forgetPendingSave, readPendingSave, rememberPendingSave, type SaveAttempt } from '#lib/pending-save.ts';
  import type { Document } from '#lib/server/document.ts';
  import type { PageProps } from './$types';

  let { data: loaded, form }: PageProps = $props();
  let data = $derived(loaded);
  let refreshError = $state<string>();
  let confirmed = $state.raw<{ data: PageProps['data']; document: Document }>();
  const deniedSave = $derived(form?.deniedSave);
  const signedIn = $derived(deniedSave?.signedIn ?? data.signedIn);
  let saveRequestError = $state.raw<{ message: string; requestId?: string; retrySave: boolean; recovered?: boolean }>();
  // The save this page sent or recovered. Without one, the page can itself be the answer to a refused save.
  let attempt = $state.raw<SaveAttempt & { body?: string }>();
  let fallback: string | undefined;
  const current = $derived<Partial<SaveAttempt>>(attempt ?? form ?? {});
  const unavailable = $derived(current.unavailable);
  const memberCanEdit = $derived(!deniedSave && data.canEdit);
  const canEdit = $derived(memberCanEdit && !unavailable);
  const savedDocument = $derived(deniedSave || unavailable ? null : confirmed?.data === data ? confirmed.document : data.document);
  let draft = $state.raw<{ data: PageProps['data']; body: string }>();
  let editor = $state.raw<HTMLTextAreaElement>();
  let saving = $state(false);
  let confirmedRefresh = $state.raw<PageProps['data']>();
  const docEl = typeof document < 'u' && document;
  const q = <T extends Element>(s: string) => docEl ? docEl.querySelector<T>(s) : null;
  const alive = (visit: PageProps['data']) => editor && data === visit;
  let saveId = $state.raw<string>(q<HTMLInputElement>('[name=save]')?.value || uuid());
  // Include the account key so the browser does not restore one account's typed text into another's page.
  function field(name: string) {
    return data.account ? `${name}-${data.account}` : name;
  }
  function setDraft(body: string) {
    if (lateSave?.from === data) lateSave = undefined;
    draft = { data, body };
  }
  const sent = $derived(current.sent ?? []);
  const draftBody = $derived(draft?.data === data ? draft.body : form?.body ?? savedDocument?.body ?? '');
  const edited = $derived(draftBody !== (savedDocument?.body ?? ''));
  const revision = $derived(current.revision ?? savedDocument?.revision ?? '');
  const target = $derived(current.target || savedDocument?.id || '');
  const firstSave = $derived(!target && !revision);
  const scopeOf = (d: PageProps['data']) => d.draftScope;
  const hasMsg = $derived(form?.message);
  const saveError = $derived(saveRequestError ?? (hasMsg ? form : undefined));
  const copy = 'Copy your draft to keep your changes.';

  // The text outlives its stored copy. Only a change to the text starts another lifetime.
  let deadline: ReturnType<typeof draftDeadline> | undefined;
  function remember(body = draftBody, expected?: string, after?: string) {
    deadline ??= draftDeadline();
    const scope = hasMsg ? form!.scope : scopeOf(data);
    return rememberPendingSave(scope, { revision, target, sent, unavailable, body, after }, deadline, expected);
  }

  function edit(body: string) {
    if (body === draftBody) return;
    setDraft(body);
    deadline = setDeadline(draftDeadline());
    if (sent.length || nativeSave === saveId) remember(body);
  }

  // The server-rendered editor already accepts input while scripts load.
  const initial = q<HTMLTextAreaElement>('#text');
  let preHydrated = false;
  if (initial && initial.name === field('body') && initial.value !== initial.defaultValue) {
    preHydrated = true;
    edit(initial.value);
  }

  // Retry failed storage writes even on reload.
  function retryWrite() {
    if (canEdit && deadline?.fallback) {
      const entry = remember();
      if (saving && latestSubmission && entry) latestSubmission.pending = entry;
    }
  }

  // Keep the original expiry until the matching save is confirmed. A read-only
  // editor must not recreate a cleared draft while its next read is pending.
  let leaving = false;
  $effect(() => {
    isDirty = !!editor && edited;
    if (seenPending && !isDirty) seenPending = void forgetPendingSave(seenPending);
    return () => { isDirty = false; };
  });
  beforeNavigate(({ willUnload }) => {
    leaving = !willUnload;
    retryWrite();
  });

  // Capture unsent text only when the next route is ready. Loading Help can take several keystrokes.
  onNavigate(() => {
    if (!canEdit) return;
    if (sent.length && attempt?.body === draftBody) return;
    if (sent.length) retryWrite();
    else if (edited) remember();
  });

  setHide(() => {
    if (preHydrated && editor && canEdit && edited && !sent.length && !nativeSave && deadline) remember(draftBody, undefined, saveId);
  });

  function reset(clear?: boolean) {
    refreshError = saveRequestError = attempt = fallback = seenPending = undefined;
    saving = false;
    if (clear) {
      draft = undefined;
      deadline = setDeadline();
    }
  }

  // Preload separately so an outage cannot replace a working editor with the error page.
  async function refreshSaved(visit: PageProps['data'], id: string, save: NonNullable<typeof lateSave>) {
    saveRequestError = undefined;
    confirmedRefresh = visit;
    let requestId: string | undefined;
    try {
      // Keep this preload out of the cache for the next ordinary visit.
      const result = await preloadData('/?document=' + id + '&refresh=' + uuid());
      if (!alive(visit)) return;
      const next = result.type === 'loaded' && result.data;
      if (next && scopeOf(next as PageProps['data']) === scopeOf(visit) && next.document?.id === id) {
        reset(true);
        data = next as PageProps['data'];
        if (leaving) lateSave = { ...save, from: next as PageProps['data'] };
        return;
      }
      requestId = (result.type === 'error' && result.error?.requestId) || undefined;
    } catch {
      // Fall through to report the refresh error for this visit.
    } finally {
      if (confirmedRefresh === visit) confirmedRefresh = undefined;
    }
    if (alive(visit)) refreshError = requestId || visit.requestId;
  }

  // A different revision may be newer. Only reread a known predecessor of this save
  // (including a retry after a lost reply), or an empty editor that beat creation.
  $effect(() => {
    const save = lateSave;
    const visit = data;
    if (!save || save.from === visit) return;
    const doc = savedDocument;
    lateSave = leaving ? { ...save, from: visit } : undefined;
    if (!visit.readOnlyMessage || save.scope !== scopeOf(visit) || (doc && doc.id !== save.id)) return;
    if (doc && (doc.revision === save.revision || !save.previous.includes(doc.revision))) {
      // The return read already has the confirmed save or a subsequent edit.
      reset(true);
    } else if (doc || (save.creating && !visit.document)) {
      // The save is confirmed. Keep the draft visible until the refresh finishes.
      void refreshSaved(visit, save.id, save);
    }
  });

  function recover(expected?: string) {
    const visit = data;
    const local = draft?.data === visit;
    // While the site is off, the page does not know whose draft it is. The draft waits.
    if (!visit.enabled) return;
    const f = form;
    const recovered = readPendingSave(f ? f.scope : scopeOf(visit));
    const saved = savedDocument;
    const ids = sent;
    if (!expected) clearNative(saved?.revision);
    if (f?.message) {
      const { scope, native, body: fb } = f;
      if (expected || !scope) return;
      const submitted = native && nativeDeadline(native);
      if (local) return void remember();
      const pending = recovered?.pending;
      const sameDoc = pending?.target === target;
      const sameAttempt = pending?.sent.some(id => ids.includes(id));
      const keepPending = sameDoc && !sameAttempt && (pending.after ? ids.includes(pending.after)
        : !native && pending.sent.length && saved && fb === saved.body);
      if ((native && !submitted) || keepPending) {
        if (sameDoc && pending) {
          setDraft(pending.body);
          deadline = setDeadline(pending.deadline);
          if (pending.sent.length) attempt = pending;
        } else deadline = setDeadline() || draftDeadline({ expires: 0 });
        return;
      }
      deadline = setDeadline(sameAttempt && pending ? pending.deadline : submitted || draftDeadline());
      remember();
      return;
    }
    if (!recovered) return;
    const { pending, raw } = recovered;
    if (expected && (raw !== expected || (local && edited))) return;
    // A retry can outgrow the stored copy. Its save ID still identifies the revision
    // on the return read, but only for the exact copy that retry owns.
    const submission = latestSubmission?.pending === raw && latestSubmission;
    const rev = saved?.revision ?? '';
    const drop = () => forgetPendingSave(raw);
    const { body, target: pt, sent: ps, revision: pr, unavailable: pu } = pending;
    const exact = submission && rev === submission.id;
    if (saved) {
      const sameBody = saved.body === body;
      if (submission && submission.seen && !sameBody && !exact) return void drop();
      // A first save has no document ID yet. Its submitted revision can identify the new document.
      // Keep an unmatched first-save draft with different text visible as a conflict instead of hiding it.
      if (!(pt ? pt === saved.id : exact || ps.includes(rev))) {
        if (pt || submission) {
          if (sameBody && !pt) (submission as NonNullable<typeof latestSubmission>).seen = true;
          return;
        }
        if (sameBody) return void drop();
      } else if (sameBody || exact) {
        // The save is confirmed, as if its reply had arrived. Text typed from here on is an ordinary edit.
        confirmed = { data: visit, document: saved };
        // The read can see the stored body while a retry is still in flight.
        // An exact revision retires its fallback even if the reply never arrives.
        if (submission && !exact) {
          submission.seen = true;
          fallback = raw;
        } else drop();
        return;
      }
    }
    attempt = pu || (pt && !saved) ? { ...pending, unavailable: true } : pending;
    // Early typing stays visible for copying even if the old document is gone.
    // In that case leave the rejected draft in storage for a later visit.
    if (!local) {
      setDraft(body);
      deadline = setDeadline(pending.deadline);
    } else if (ps.length && canEdit) remember(draft!.body);
    // Nothing was sent, so this is only typed text and the page holds it again. While the member cannot edit, the stored
    // draft stays, because that may change soon.
    if (canEdit && !ps.length) return drop();
    const retry = [pr, ...ps].includes(rev);
    saveRequestError = {
      retrySave: retry,
      recovered: true,
      message: !canEdit
        ? (memberCanEdit ? 'This document is no longer available. ' : 'You cannot save right now. ') + copy
        : retry ? 'Your previous save was interrupted. Reopening discards your draft.'
        : 'A newer revision exists. Copy your draft, then reopen and retry.'
    };
  }

  $effect(() => {
    const pending = lateRecovery;
    if (!pending || leaving) return;
    lateRecovery = undefined;
    untrack(() => recover(pending));
  });

  afterNavigate(() => {
    leaving = false;
    lateRecovery = undefined;
    reset();
    if (draft?.data !== data) deadline = setDeadline();
    recover();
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
    const get = (name: string) => String(formData.get(name) ?? '');
    const body = get(field('body')).replaceAll('\r\n', '\n');
    const submittedData = data;
    const creating = firstSave;
    preHydrated = false;
    formData.set('confirmation', 'inline');
    const rev = get('revision');
    const sentIds = [...new Set([...formData.getAll('sent'), formData.get('save')].map(String))];
    attempt = { revision: rev, target, sent: sentIds };
    const entry = remember(body) ?? fallback;
    const previous = [rev, ...sentIds];
    const submission: typeof latestSubmission = { pending: entry, id: saveId };
    latestSubmission = submission;
    saveId = uuid();
    saveRequestError = undefined;
    saving = true;
    let result: ReturnType<typeof deserialize>;
    const unknownError = { type: 'error' } as ReturnType<typeof deserialize>;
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
        parsed = !text && !response.ok ? undefined : deserialize(text);
      } catch (cause) {
        if (response.ok && !response.redirected) throw cause;
      }
      if (parsed && ['success', 'failure', 'redirect', 'error'].includes(parsed.type)) {
        result = parsed;
        if (result.type === 'error' || result.type === 'failure') result.status = response.status;
      } else if (response.redirected) {
        result = { type: 'redirect', status: 303, location: response.url };
      } else if (response.ok) {
        throw new Error('Unexpected response');
      } else {
        result = isStr((parsed as { message?: unknown })?.message)
          ? { type: 'error', status: response.status, error: parsed as unknown as App.Error }
          : unknownError;
      }
    } catch {
      result = unknownError;
    }
    // Only retire this submission's exact entry, including the sign-in, save IDs and text.
    const type = result.type;
    const payload = (result as { data?: Record<string, unknown> }).data;
    const head = type === 'success' && payload?.savedHead as Omit<Document, 'body'>;
    const latest = submission === latestSubmission;
    if (latest) latestSubmission = undefined;
    const pendingEntry = submission.pending;
    const switched = type === 'failure' && payload?.switched;
    if (switched && pendingEntry && latest) forgetPendingSave(pendingEntry);
    // A full tab may hold another document's draft. Refresh this save without removing that draft.
    const reconcile = head && (latest || submission.seen) && (pendingEntry ? forgetPendingSave(pendingEntry) : canRefresh(head.id));
    // A later page owns its own editor, including any save in progress.
    const stale = !alive(submittedData);
    if (reconcile && (stale || leaving)) {
      lateSave = { ...head, scope: scopeOf(submittedData), creating, previous, from: stale ? undefined : data };
    } else if (stale && !head && !switched && latest && pendingEntry) {
      if (submission.seen) {
        if (isDirty) seenPending = pendingEntry;
        else forgetPendingSave(pendingEntry);
      } else lateRecovery = pendingEntry;
    }
    if (stale) return;
    try {
      if (type === 'error') {
        const { error: err, status } = result;
        const requestId = err?.requestId;
        const retry = !requestId || (status as number) >= 500;
        saveRequestError = {
          requestId,
          retrySave: retry,
          message: retry ? 'The save could not be confirmed. Retry or reopen.'
            : err?.message ?? 'The save request was rejected.'
        };
        return;
      }
      if (head) {
        confirmed = { data: submittedData, document: { ...head, body } };
        reset(true);
      }
      const doc = document;
      const focused = doc.activeElement;
      await applyAction(result);
      if (!alive(submittedData)) return;
      // The answer now says what the save was aimed at and why it was refused.
      if (type === 'failure') {
        attempt = undefined;
        remember(draftBody, pendingEntry);
      }
      const focus = { preventScroll: true };
      if (head && focused instanceof HTMLElement && focused.isConnected
        && doc.activeElement === doc.body) focused.focus(focus);
      // The save button is gone, and copying the text comes next.
      if (unavailable) editor?.focus(focus);
    } finally {
      if (data === submittedData) saving = false;
    }
  }
  const docQuery = (id = savedDocument?.id) => (id ? '&document=' + id : '');
  const exportHref = (format: string) => '/export?format=' + format + docQuery();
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
    {#if signedIn || hasMsg}
      <form method="POST" action={documentAction('save', target)} aria-labelledby="doc" data-draft-scope={scopeOf(data)} onsubmit={submitSave}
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
        <p role="status">{saving ? 'Saving…' : refreshError ? '' : confirmedRefresh === data ? 'Refreshing saved document…'
          : saveError ? '' : edited ? 'Unsaved changes' : savedDocument ? 'Saved' : ''}</p>
        <p role="alert">
          {#if refreshError}
            Could not refresh the saved document. Reopen to see the latest version. Request ID <code>{refreshError}</code>
          {:else if saveError}
            {(firstSave && !unavailable ? 'Create document' : 'Save') + ' failed.'} {saveError.message} {(saveError.requestId ? 'R' : 'Editor r') + 'equest ID'} <code>{saveError.requestId ?? data.requestId}</code>
          {/if}
        </p>
        <div class="actions">
          {#if canEdit}<button aria-disabled={saving}>{saveError?.retrySave ? (firstSave ? 'Retry creating document' : 'Retry save') : firstSave ? 'Create document' : 'Save changes'}</button>{/if}
          {#if refreshError || (saveError && memberCanEdit)}
            <a href="/" data-sveltekit-reload onclick={refreshError ? undefined : reopen}>Reopen saved document</a>
          {/if}
        </div>
        {#if (deniedSave?.canExport ?? data.canExport) && (savedDocument || (hasMsg && !unavailable))}
          <nav class="actions" aria-label="Export saved document">
            <a href={exportHref('txt')} download>Export text</a>
            <a href={exportHref('md')} download>Export Markdown</a>
            <a href={exportHref('html')} download>Export HTML</a>
          </nav>
        {/if}
      </form>
    {/if}
    {#if canEdit}
      <form method="POST" enctype="multipart/form-data"
        action={documentAction('import')}>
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
        <form method="POST" action={documentAction('delete')} aria-label="Delete saved document">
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
