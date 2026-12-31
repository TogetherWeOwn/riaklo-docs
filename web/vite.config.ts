import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { documentCsp } from 'suite-web-shell/edge-security';

const helpExpiry = readFileSync(new URL('./src/lib/help-draft-expiry.js', import.meta.url), 'utf8');
const helpExpiryHash = 'sha256-' + createHash('sha256').update(helpExpiry).digest('base64');

export default defineConfig({
  plugins: [sveltekit({
    adapter: adapter({ config: 'svelte-build.toml' }),
    inlineStyleThreshold: 1200,
    csp: {
      ...documentCsp,
      directives: {
        ...documentCsp.directives,
        'script-src': [...(documentCsp.directives['script-src'] ?? []), helpExpiryHash],
        'style-src-attr': [
          ...documentCsp.directives['style-src-attr'],
          // SvelteKit's live region uses this style to stay visually hidden.
          'sha256-S8qMpvofolR8Mpjy4kQvEm7m1q8clzU4dfDH0AmvZjo='
        ]
      }
    }
  })]
});
