//! Source-preserving document editing and revision-checked autosave.

mod document;
mod editor;

pub use document::{Block, BlockKind, Document, Edit, Format, InvalidEdit};
pub use editor::{CommitError, Editor, Revision, RevisionStore, SaveBatch, SaveError, Snapshot};

pub mod portable;
