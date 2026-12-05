<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import type { Document } from '#lib/server/document.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let confirmed = $state.raw<{ data: PageProps['data']; document: Document }>();
  const deniedSave = $derived(form?.deniedSave);
  const signedIn = $derived(deniedSave?.signedIn ?? data.signedIn);
  const canEdit = $derived(!deniedSave && data.canEdit);
  const canExport = $derived(deniedSave?.canExport ?? data.canExport);
  const savedDocument = $derived(deniedSave ? null : confirmed?.data === data ? confirmed.document : data.document);
  let edited = $state(false);
  let saving = $state(false);
  const saveStatus = $derived(saving ? 'Saving…' : form?.message ? '' : edited ? 'Unsaved changes' : savedDocument ? 'Saved' : '');

  const save: SubmitFunction = ({ formData, cancel }) => {
    if (saving || !canEdit) return cancel();
    const body = String(formData.get('body') ?? '').replaceAll('\r\n', '\n');
    const submittedData = data;
    formData.set('confirmation', 'inline');
    saving = true;
    return async ({ result, update }) => {
      try {
        if (result.type === 'success' && result.data?.savedHead) {
          const { id, revision } = result.data.savedHead as Pick<Document, 'id' | 'revision'>;
          confirmed = { data: submittedData, document: { id, revision, body } };
          edited = false;
        }
        const focused = document.activeElement;
        await update({ refreshAll: false, reset: false, navigate: false });
        if (result.type === 'success' && focused instanceof HTMLElement && focused.isConnected
          && document.activeElement === document.body) focused.focus({ preventScroll: true });
      } finally {
        saving = false;
      }
    };
  };
  const exportLink = $derived(savedDocument ? `&document=${savedDocument.id}` : '');
</script>

<svelte:head><title>{data.appName}</title></svelte:head>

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
      <textarea id="document" name="body" rows="16" spellcheck="true" readonly={!canEdit || saving}
        value={form?.body ?? savedDocument?.body ?? ''}
        oninput={(event) => edited = event.currentTarget.value !== (savedDocument?.body ?? '')}></textarea>
      <input type="hidden" name="revision" value={form?.revision ?? savedDocument?.revision ?? ''} />
      <p class="feedback" role="status">{saveStatus}</p>
      <p class="feedback" role="alert">{#if form?.message}{form.revision ? 'Save failed.' : 'Create document failed.'} {form.message} Request ID <code>{form.requestId}</code>{/if}</p>
      <div class="actions">
        {#if canEdit}<button type="submit" aria-disabled={saving}>{form?.retrySave ? (form.revision ? 'Retry save' : 'Retry creating document') : savedDocument ? 'Save changes' : 'Create document'}</button>{/if}
        {#if form?.message && canEdit}<a href="/" data-sveltekit-reload>Reopen saved document</a>{/if}
      </div>
      {#if canExport && (savedDocument || form?.message)}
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
      <input id="import-file" name="file" type="file" aria-describedby="import-format-help" accept=".md,.markdown,.htm,.html" required />
      <p id="import-format-help">HTML imports keep text, links, lists, and basic formatting. Markdown imports display raw HTML as text.</p>
      <input type="hidden" name="revision" value={savedDocument?.revision ?? ''} />
      <button type="submit" disabled={saving || edited || !!form?.message}>
        {savedDocument ? 'Replace with imported file' : 'Import document'}
      </button>
      {#if edited || form?.message}<p>Save your changes or reopen the saved document before importing.</p>{/if}
    </form>
  {/if}
  {#if data.deletion === 'requested'}
    <p role="status">Deletion was requested and may take a few minutes.</p>
  {:else if data.deletion === 'complete'}
    <p role="status">Saved document deleted.</p>
  {/if}
  {#if savedDocument && data.canViewVersions && !edited && !saving && !form?.message}
    <p><a href={`/versions?document=${savedDocument.id}`}>Version history</a></p>
  {/if}
  {#if savedDocument && data.canDelete && !saving}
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
    <form method="POST" action="/auth/signout"><button>Sign out</button></form>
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
