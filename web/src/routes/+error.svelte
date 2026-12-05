<script lang="ts">
  import { page } from '$app/state';
</script>

<svelte:head><title>Request failed</title></svelte:head>

<h1>Request failed</h1>
<p>{page.error?.message}</p>
<p>Request ID <code data-request-id>{page.error?.requestId}</code></p>
{#if page.error?.canExport}
  <p><a href="/export" download>Export text</a> <a href="/export?format=md" download>Export Markdown</a> <a href="/export?format=html" download>Export HTML</a></p>
  <form method="POST" action="/auth/signout"><button>Sign out</button></form>
{:else}
  <a href="/">Return to the editor</a>
{/if}
<p><a data-report-problem href="/support/report">Report a problem</a></p>
