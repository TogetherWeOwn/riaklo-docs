<script lang="ts">
  import { page } from '$app/state';

  const title = $derived(page.error?.retry === 'signin' ? 'Sign-in failed'
    : page.error?.retry === 'open' ? 'Could not open the editor' : 'Request failed');
</script>

<svelte:head><title>{title}</title></svelte:head>

<h1>{title}</h1>
<p>{page.error?.message}</p>
<p>Request ID <code data-request-id>{page.error?.requestId}</code></p>
{#if page.error?.canExport}
  <p><a href="/export" download>Export text</a> <a href="/export?format=md" download>Export Markdown</a> <a href="/export?format=html" download>Export HTML</a></p>
  <form method="POST" action="/auth/signout"><button>Sign out</button></form>
{:else}
  <a href="/">Return to the editor</a>
{/if}
{#if page.error?.retry === 'signin'}
  <form method="POST" action="/auth/start"><button>Retry sign-in</button></form>
{:else if page.error?.retry === 'open'}
  <a href={page.url.pathname + page.url.search} data-sveltekit-reload>Retry opening the editor</a>
{/if}
<p><a data-report-problem href="/support/report">Report a problem</a></p>
