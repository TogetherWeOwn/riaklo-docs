use crate::{Document, Edit, InvalidEdit};

pub type Revision = u64;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CommitError {
    Conflict {
        expected: Revision,
        actual: Revision,
    },
    RevisionExhausted,
    InvalidEdit(InvalidEdit),
}

#[derive(Debug, Eq, PartialEq)]
pub enum SaveError<E> {
    Rejected(CommitError),
    Storage(E),
}

/// A nonempty batch of consecutive source edits against one persisted revision.
#[derive(Clone, Copy, Debug)]
pub struct SaveBatch<'a> {
    expected_revision: Revision,
    revision: Revision,
    operations: &'a [Edit],
}

impl<'a> SaveBatch<'a> {
    pub fn expected_revision(&self) -> Revision {
        self.expected_revision
    }

    pub fn revision(&self) -> Revision {
        self.revision
    }

    pub fn operations(&self) -> &'a [Edit] {
        self.operations
    }
}

/// Storage for one document. The editor only submits edits through this boundary.
pub trait RevisionStore {
    type Error;

    /// Atomically apply all operations and advance the revision if the stored
    /// revision matches the expected revision. Reject both stale and future
    /// revisions with Conflict. A rejected batch must leave storage intact.
    fn commit(&mut self, batch: SaveBatch<'_>) -> Result<(), SaveError<Self::Error>>;
}

/// A persisted revision and its document. Store adapters can use this to
/// validate and apply a batch before publishing it with a compare-and-swap.
#[derive(Debug)]
pub struct Snapshot {
    revision: Revision,
    document: Document,
}

impl Snapshot {
    pub fn new(revision: Revision, document: Document) -> Self {
        Self { revision, document }
    }

    pub fn revision(&self) -> Revision {
        self.revision
    }

    pub fn document(&self) -> &Document {
        &self.document
    }

    pub fn apply(&mut self, batch: SaveBatch<'_>) -> Result<(), CommitError> {
        if self.revision != batch.expected_revision {
            return Err(CommitError::Conflict {
                expected: batch.expected_revision,
                actual: self.revision,
            });
        }

        // Offsets are relative to the preceding operation. Stage the whole
        // batch so one invalid offset cannot publish a partial document.
        let mut document = Document::import(self.document.format(), self.document.export());
        for operation in batch.operations {
            document
                .apply(operation)
                .map_err(CommitError::InvalidEdit)?;
        }
        *self = Self::new(batch.revision, document);
        Ok(())
    }
}

#[derive(Debug)]
struct UnconfirmedSave {
    operation_count: usize,
    source: String,
}

#[derive(Debug)]
pub struct Editor {
    document: Document,
    saved_revision: Revision,
    pending: Vec<Edit>,
    undo: Vec<Edit>,
    redo: Vec<Edit>,
    unconfirmed: Option<UnconfirmedSave>,
}

impl Editor {
    pub fn new(snapshot: Snapshot) -> Self {
        Self {
            document: snapshot.document,
            saved_revision: snapshot.revision,
            pending: Vec::new(),
            undo: Vec::new(),
            redo: Vec::new(),
            unconfirmed: None,
        }
    }

    pub fn document(&self) -> &Document {
        &self.document
    }

    pub fn saved_revision(&self) -> Revision {
        self.saved_revision
    }

    pub fn pending_operations(&self) -> &[Edit] {
        &self.pending
    }

    /// Returns whether the source changed. Invalid and no-op edits leave history intact.
    pub fn edit(&mut self, operation: Edit) -> Result<bool, InvalidEdit> {
        let Some(inverse) = self.document.apply(&operation)? else {
            return Ok(false);
        };
        self.pending.push(operation);
        self.undo.push(inverse);
        self.redo.clear();
        Ok(true)
    }

    pub fn undo(&mut self) -> bool {
        self.apply_history(true)
    }

    pub fn redo(&mut self) -> bool {
        self.apply_history(false)
    }

    fn apply_history(&mut self, undoing: bool) -> bool {
        let (from, to) = if undoing {
            (&mut self.undo, &mut self.redo)
        } else {
            (&mut self.redo, &mut self.undo)
        };
        let Some(operation) = from.pop() else {
            return false;
        };
        // The inverse was recorded against this exact state, and only the
        // editor can mutate the source.
        let inverse = self
            .document
            .apply(&operation)
            .expect("history offsets are valid")
            .expect("a history edit changes the source");
        to.push(inverse);
        self.pending.push(operation);
        true
    }

    /// Flushes queued edits in a single revision. Callers choose when to flush.
    /// After a storage error, retries send the same prefix until it is confirmed.
    /// If that retry conflicts, read the current snapshot and call
    /// [Self::confirm_saved] before attempting conflict resolution.
    pub fn flush<S: RevisionStore>(
        &mut self,
        store: &mut S,
    ) -> Result<Option<Revision>, SaveError<S::Error>> {
        if self.pending.is_empty() {
            return Ok(None);
        }

        let revision = self
            .saved_revision
            .checked_add(1)
            .ok_or(SaveError::Rejected(CommitError::RevisionExhausted))?;
        let operation_count = self
            .unconfirmed
            .as_ref()
            .map_or(self.pending.len(), |save| save.operation_count);
        match store.commit(SaveBatch {
            expected_revision: self.saved_revision,
            revision,
            operations: &self.pending[..operation_count],
        }) {
            Ok(()) => {
                self.accept_save(revision, operation_count);
                Ok(Some(revision))
            }
            Err(error @ SaveError::Storage(_)) => {
                self.unconfirmed.get_or_insert_with(|| UnconfirmedSave {
                    operation_count,
                    source: self.document.export().to_owned(),
                });
                Err(error)
            }
            Err(error) => Err(error),
        }
    }

    /// Confirms an interrupted save by comparing its exact source and target
    /// revision against a fresh store snapshot. Later local edits and history
    /// are preserved. A mismatch leaves the editor intact.
    pub fn confirm_saved(&mut self, stored: &Snapshot) -> bool {
        let Some(save) = &self.unconfirmed else {
            return false;
        };
        if self.saved_revision.checked_add(1) != Some(stored.revision)
            || stored.document.format() != self.document.format()
            || stored.document.export() != save.source
        {
            return false;
        }

        self.accept_save(stored.revision, save.operation_count);
        true
    }

    /// Starts from a newer stored revision and queues the caller's resolved
    /// source as a new edit. The caller can inspect both versions before choosing
    /// the resolution. History now starts at the newer stored document because
    /// earlier byte offsets belong to the old source.
    pub fn resolve_conflict(&mut self, stored: Snapshot, resolved: String) -> bool {
        if stored.revision <= self.saved_revision {
            return false;
        }

        *self = Self::new(stored);
        let full_source = 0..self.document.export().len();
        self.edit(Edit {
            range: full_source,
            replacement: resolved,
        })
        .expect("the full source range is valid");
        true
    }

    fn accept_save(&mut self, revision: Revision, operation_count: usize) {
        self.saved_revision = revision;
        drop(self.pending.drain(..operation_count));
        self.unconfirmed = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Format;

    #[test]
    fn invalid_operation_does_not_publish_a_batch_prefix() {
        let mut stored = Snapshot::new(1, Document::import(Format::PlainText, "abc"));
        let operations = [
            Edit {
                range: 0..1,
                replacement: "🦀".into(),
            },
            Edit {
                range: 1..2,
                replacement: "x".into(),
            },
        ];
        let result = stored.apply(SaveBatch {
            expected_revision: 1,
            revision: 2,
            operations: &operations,
        });
        assert_eq!(result, Err(CommitError::InvalidEdit(InvalidEdit)));
        assert_eq!(stored.revision(), 1);
        assert_eq!(stored.document().export(), "abc");
    }
}
