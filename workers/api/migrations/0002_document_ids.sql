CREATE TABLE documents_with_ids (
    id TEXT PRIMARY KEY NOT NULL,
    owner TEXT UNIQUE NOT NULL,
    revision TEXT NOT NULL,
    saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

-- Existing revisions are UUIDs. Reuse each current revision once to assign an
-- address without changing its owner, revision, or body storage key.
INSERT INTO documents_with_ids (id, owner, revision, saved_at)
SELECT revision, owner, revision, saved_at FROM documents;
DROP TABLE documents;
ALTER TABLE documents_with_ids RENAME TO documents;
