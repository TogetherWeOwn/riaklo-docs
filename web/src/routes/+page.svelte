<script lang="ts">
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const savedDocument = $derived(data.document || null);
  let edited = $state(false);
  const exportLink = $derived(savedDocument ? `&document=${savedDocument.id}` : '');
</script>

<svelte:head><title>{data.appName}</title></svelte:head>

<h1 id="editor-heading">Your document</h1>
{#if !data.enabled}
  <p>The editor is currently unavailable. Request ID <code>{data.requestId}</code></p>
{:else}
  {#if !data.signedIn}
    <form method="POST" action="/auth/start"><button>Sign in</button></form>
  {/if}
  {#if data.signedIn || form?.message}
    <form method="POST" action={savedDocument ? `/?/save&document=${savedDocument.id}` : '/?/save'} aria-labelledby="editor-heading">
      <label for="document">Document Markdown</label>
      <textarea id="document" name="body" rows="16" spellcheck="true" readonly={!data.canEdit}
        value={form?.body ?? savedDocument?.body ?? ''}
        oninput={(event) => edited = event.currentTarget.value !== (savedDocument?.body ?? '')}></textarea>
      <input type="hidden" name="revision" value={form?.revision ?? savedDocument?.revision ?? ''} />
      {#if form?.message}
        <p role="alert">{form.message} Request ID <code>{form.requestId}</code></p>
      {:else}
        <p role="status">{edited ? 'Unsaved changes' : savedDocument ? 'Saved' : ''}</p>
      {/if}
      <div class="actions">
        {#if data.canEdit}<button type="submit">{savedDocument ? 'Save changes' : 'Create document'}</button>{/if}
        {#if data.canExport && (savedDocument || form?.message)}
          <a href={`/export?format=txt${exportLink}`} download>Export text</a>
          <a href={`/export?format=md${exportLink}`} download>Export Markdown</a>
          <a href={`/export?format=html${exportLink}`} download>Export HTML</a>
        {/if}
        {#if form?.message && data.canEdit}<a href="/">Reopen saved document</a>{/if}
      </div>
    </form>
  {/if}
  {#if data.canEdit}
    <form method="POST" enctype="multipart/form-data"
      action={savedDocument ? `/?/import&document=${savedDocument.id}` : '/?/import'}>
      <label for="import-file">Markdown or HTML file (up to 1 MB)</label>
      <input id="import-file" name="file" type="file" aria-describedby="import-format-help" accept=".md,.markdown,.htm,.html" required />
      <p id="import-format-help">HTML imports keep text, links, lists, and basic formatting. Markdown imports display raw HTML as text.</p>
      <input type="hidden" name="revision" value={savedDocument?.revision ?? ''} />
      <button type="submit" disabled={edited || !!form?.message}>
        {savedDocument ? 'Replace with imported file' : 'Import document'}
      </button>
      {#if edited || form?.message}<p>Save your changes or reopen the saved document before importing.</p>{/if}
    </form>
  {/if}
  {#if data.signedIn}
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
    border: 1px solid currentColor;
    border-radius: 0.35rem;
  }

  label { display: block; margin-block-end: 0.25rem; }
  button { font: inherit; padding-inline: var(--suite-space-2); cursor: pointer; }
  button, .actions a { min-block-size: 3rem; }
  .actions a { display: inline-flex; align-items: center; }
  .actions { display: flex; flex-wrap: wrap; gap: var(--suite-space-2); margin-block: var(--suite-space-2); }
</style>
