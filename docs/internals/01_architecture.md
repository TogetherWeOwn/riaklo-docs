# Architecture

- **Web Worker** (`web/`, SvelteKit): the editor and document pages. It is the only public entry.
- **API Worker** (`workers/api/`, Rust, D1): documents and their revisions. It is private and trusts only the web Worker's binding.
- **Conversion** (`crates/document-editor/`): Markdown and HTML.
- **Uptime watch** (`workers/reliability/`).
- Accounts, billing, entitlements and the shell come from the core repo, pinned by tag and commit.

## Durable decisions

- The head advances only on the expected revision, so two editors never overwrite each other silently, and a failed write leaves the last confirmed body readable.
- A page names each save, and the name becomes the revision. A page that lost a reply knows its own save by that name, never by its text, because another device can save the same text.
