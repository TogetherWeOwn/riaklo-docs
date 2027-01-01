<script lang="ts">
  import { beforeNavigate } from '$app/navigation';
  import type { PageProps } from './$types';

  const key = 'editor-pending-save';
  let { data }: PageProps = $props();
  const back = $derived(`/?document=${data.head.id}`);
  const restore = $derived(`/versions?/restore&document=${data.head.id}`);

  let restoring = $state(false);
  let error = $state('');
  let leaving = false;
  beforeNavigate(() => { leaving = true; });
  async function submitRestore(event: SubmitEvent) {
    event.preventDefault();
    if (restoring) return;
    const form = event.currentTarget as HTMLFormElement;
    const formData = new FormData(form);
    formData.set('confirmation', 'enhanced');
    restoring = true;
    error = '';
    leaving = false;
    const head = data.head;
    const destination = back;
    let pending: string | undefined;
    try {
      const value = sessionStorage.getItem(key) ?? 'null';
      const draft = JSON.parse(value);
      if (data.draftScope && draft?.scope === data.draftScope && draft.target === head.id) pending = value;
    } catch {
      // Restore can proceed when tab storage is unavailable.
    }
    try {
      const response = await fetch(form.action, {
        method: 'POST',
        headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
        cache: 'no-store',
        body: new URLSearchParams(formData as unknown as URLSearchParams)
      });
      const result = JSON.parse(await response.text());
      if (result.type === 'redirect' && result.location === destination && pending) {
        try {
          if (sessionStorage.getItem(key) === pending) {
            sessionStorage.removeItem(key);
            sessionStorage.removeItem('s');
          }
        } catch {
          // Browsers can disable storage.
        }
      }
      if (!form.isConnected || data.head !== head || leaving) return;
      if (result.type === 'redirect') location.assign(result.location);
      else error = result.error?.message || 'The request could not be completed.';
    } catch {
      if (!form.isConnected || data.head !== head || leaving) return;
      error = 'The request could not be completed.';
    } finally {
      restoring = false;
    }
  }
</script>

<svelte:head><title>Version history · {data.appName}</title></svelte:head>

<h1>Version history</h1>
<p><a href={back}>Back to your document</a></p>
{#if data.versions.length > 0}
  <p id="version-timestamp">Older versions may show the time they were replaced.</p>
{/if}
{#if error}
  <p role="alert">{error}</p>
{:else if data.versions.length === 0}
  <p>No earlier versions are available.</p>
{:else if data.canRestore}
  <form method="POST" action={restore} onsubmit={submitRestore}>
    <input type="hidden" name="revision" value={data.head.revision} />
    <label for="version">Version (UTC)</label>
    <select id="version" name="restore" aria-describedby="version-timestamp" required>
      <option value="" selected disabled>Choose a version</option>
      {#each data.versions as version (version.revision)}
        <option value={version.revision}>
          {new Date(version.saved_at * 1000).toISOString().slice(0, 19).replace('T', ' ')} · {version.revision.slice(0, 8)}
        </option>
      {/each}
    </select>
    <p>Restoring replaces any unsaved changes to this document in this tab.</p>
    <button type="submit" disabled={restoring}>Restore as a new save</button>
  </form>
{:else}
  <ul>
    {#each data.versions as version (version.revision)}
      {@const date = new Date(version.saved_at * 1000).toISOString()}
      <li><time datetime={date}>{date.slice(0, 19).replace('T', ' ')} UTC</time></li>
    {/each}
  </ul>
{/if}

<style>
  form {
    display: grid;
    justify-items: start;
    gap: var(--suite-space-2);
  }

  select {
    max-inline-size: 100%;
    font: inherit;
    min-block-size: 3rem;
  }
</style>
