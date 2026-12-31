<script lang="ts">
  import helpExpiry from '#lib/help-draft-expiry.js?raw';
</script>

<svelte:head>
  <title>Help and FAQs</title>
  {@html '<script>' + helpExpiry + '</script>'}
</svelte:head>

<h1>Help and FAQs</h1>

<h2>How do I keep a copy of my document?</h2>
<p>Save your changes in the editor and follow the <a href="/support/export">export instructions</a>.</p>

<h2>What if my changes didn’t save?</h2>
<p>Keep the editor tab open and copy your draft somewhere safe. Reopen the saved document to check which changes were confirmed before you try again.</p>

<h2>What should I include when something goes wrong?</h2>
<p>Follow the <a href="/support/report">problem reporting instructions</a> and include the request ID shown with the error.</p>
