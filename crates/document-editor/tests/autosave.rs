use document_editor::{
    BlockKind, CommitError, Document, Edit, Editor, Format, InvalidEdit, Revision, RevisionStore,
    SaveBatch, SaveError, Snapshot,
};
use std::ops::Range;

struct MemoryStore {
    current: Snapshot,
    attempts: usize,
    fail_before_commit: bool,
    lose_response: bool,
}

impl MemoryStore {
    fn new(revision: Revision, source: &str) -> Self {
        Self {
            current: Snapshot::new(revision, Document::import(Format::Markdown, source)),
            attempts: 0,
            fail_before_commit: false,
            lose_response: false,
        }
    }

    fn open(&self) -> Editor {
        let doc = self.current.document();
        Editor::new(Snapshot::new(
            self.current.revision(),
            Document::import(doc.format(), doc.export()),
        ))
    }
}

impl RevisionStore for MemoryStore {
    type Error = &'static str;

    fn commit(&mut self, batch: SaveBatch<'_>) -> Result<(), SaveError<Self::Error>> {
        self.attempts += 1;
        if self.fail_before_commit {
            return Err(SaveError::Storage("temporarily unavailable"));
        }
        self.current.apply(batch).map_err(SaveError::Rejected)?;
        if self.lose_response {
            return Err(SaveError::Storage("response lost"));
        }
        Ok(())
    }
}

fn edit(range: Range<usize>, replacement: &str) -> Edit {
    Edit {
        range,
        replacement: replacement.into(),
    }
}

#[test]
fn autosave_batches_utf8_edits_and_rejects_competing_revisions() {
    let mut store = MemoryStore::new(7, "# Title\r\n\r\nFirst line.\r\n");
    let mut first = store.open();
    let mut stale = store.open();
    let mut future = Editor::new(Snapshot::new(
        10,
        Document::import(Format::Markdown, store.current.document().export()),
    ));

    assert_eq!(first.flush(&mut store), Ok(None));
    assert_eq!(store.attempts, 0);
    assert_eq!(
        first.document().blocks()[0].kind,
        BlockKind::Heading { level: 1 }
    );
    first.edit(edit(2..7, "🦀")).unwrap();
    // The second operation starts one byte earlier after the first edit.
    first.edit(edit(10..15, "Next")).unwrap();
    stale.edit(edit(2..7, "Stale")).unwrap();
    future.edit(edit(2..7, "Future")).unwrap();
    assert_eq!(first.pending_operations().len(), 2);

    assert_eq!(first.flush(&mut store), Ok(Some(8)));
    assert_eq!(first.saved_revision(), 8);
    assert!(first.pending_operations().is_empty());
    assert_eq!(first.document().export(), "# 🦀\r\n\r\nNext line.\r\n");
    assert_eq!(store.open().document().export(), first.document().export());
    assert_eq!(
        &first.document().export()[first.document().blocks()[1].source.clone()],
        "Next line.\r\n"
    );

    for (editor, expected, local) in [(&mut stale, 7, "Stale"), (&mut future, 10, "Future")] {
        assert_eq!(
            editor.flush(&mut store),
            Err(SaveError::Rejected(CommitError::Conflict {
                expected,
                actual: 8
            }))
        );
        assert_eq!(editor.saved_revision(), expected);
        assert_eq!(editor.pending_operations().len(), 1);
        assert!(editor
            .document()
            .export()
            .starts_with(&format!("# {local}")));
        assert_eq!(store.current.revision(), 8);
        assert_eq!(store.current.document().export(), first.document().export());
    }
}

#[test]
fn undo_and_redo_persist_across_flushes() {
    let mut store = MemoryStore::new(0, "Café");
    let mut editor = store.open();
    assert!(!editor.undo());
    assert!(!editor.redo());
    editor.edit(edit(3..5, "🦀")).unwrap();
    editor.edit(edit(7..7, "!")).unwrap();
    assert_eq!(editor.flush(&mut store), Ok(Some(1)));
    assert_eq!(store.current.document().export(), "Caf🦀!");

    assert!(editor.undo());
    assert!(editor.undo());
    assert!(!editor.undo());
    assert_eq!(editor.flush(&mut store), Ok(Some(2)));
    assert_eq!(store.current.document().export(), "Café");

    assert_eq!(editor.edit(edit(4..5, "x")), Err(InvalidEdit));
    assert_eq!(editor.edit(edit(3..5, "é")), Ok(false));
    assert!(editor.redo());
    assert!(editor.redo());
    assert!(!editor.redo());
    assert_eq!(editor.flush(&mut store), Ok(Some(3)));
    assert_eq!(store.current.document().export(), "Caf🦀!");

    assert!(editor.undo());
    editor.edit(edit(7..7, "?")).unwrap();
    assert!(!editor.redo());
    assert_eq!(editor.flush(&mut store), Ok(Some(4)));
    assert_eq!(store.current.document().export(), "Caf🦀?");
}

#[test]
fn storage_failures_keep_pending_operations_retryable_without_overwriting() {
    let mut store = MemoryStore::new(3, "original");
    let mut editor = store.open();
    editor.edit(edit(0..8, "edited")).unwrap();

    store.fail_before_commit = true;
    assert_eq!(
        editor.flush(&mut store),
        Err(SaveError::Storage("temporarily unavailable"))
    );
    assert_eq!(store.current.revision(), 3);
    assert_eq!(store.current.document().export(), "original");
    assert_eq!(editor.saved_revision(), 3);
    assert_eq!(editor.pending_operations().len(), 1);
    store.fail_before_commit = false;
    assert_eq!(editor.flush(&mut store), Ok(Some(4)));
    assert_eq!(store.current.document().export(), "edited");

    editor.edit(edit(6..6, "!")).unwrap();
    store.lose_response = true;
    assert_eq!(
        editor.flush(&mut store),
        Err(SaveError::Storage("response lost"))
    );
    store.lose_response = false;
    assert_eq!(
        editor.flush(&mut store),
        Err(SaveError::Rejected(CommitError::Conflict {
            expected: 4,
            actual: 5
        }))
    );
    assert_eq!(store.current.revision(), 5);
    assert_eq!(store.current.document().export(), "edited!");
    assert_eq!(editor.saved_revision(), 4);
    assert_eq!(editor.pending_operations().len(), 1);
}

#[test]
fn exhausted_revision_does_not_call_storage() {
    let mut store = MemoryStore::new(Revision::MAX, "");
    let mut editor = store.open();
    editor.edit(edit(0..0, "new")).unwrap();
    assert_eq!(
        editor.flush(&mut store),
        Err(SaveError::Rejected(CommitError::RevisionExhausted))
    );
    assert_eq!(store.attempts, 0);
    assert_eq!(editor.document().export(), "new");
    assert_eq!(editor.pending_operations().len(), 1);
}
