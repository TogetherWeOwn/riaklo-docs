use std::{ops::Range, sync::OnceLock};

use pulldown_cmark::{CodeBlockKind, Event, Parser, Tag, TagEnd};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Format {
    Markdown,
    PlainText,
}

/// The exact UTF-8 input is the source of truth, including markup and line endings.
#[derive(Debug)]
pub struct Document {
    format: Format,
    source: String,
    blocks: OnceLock<Vec<Block>>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct Block {
    pub kind: BlockKind,
    /// Byte range into the current document source, including the original syntax.
    pub source: Range<usize>,
    pub children: Vec<Block>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum BlockKind {
    Paragraph,
    Heading { level: u8 },
    List { start: Option<u64> },
    ListItem,
    Quote,
    Code { info: Option<String> },
    Link { destination: String, title: String },
    Raw,
}

/// Replaces a byte range in the source after the preceding edits have been applied.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Edit {
    pub range: Range<usize>,
    pub replacement: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InvalidEdit;

impl Document {
    pub fn import(format: Format, source: impl Into<String>) -> Self {
        Self {
            format,
            source: source.into(),
            blocks: OnceLock::new(),
        }
    }

    pub fn format(&self) -> Format {
        self.format
    }

    /// Exports in the original import format, preserving all untouched bytes.
    pub fn export(&self) -> &str {
        &self.source
    }

    /// Parses the current tree on demand. A source edit invalidates cached ranges.
    pub fn blocks(&self) -> &[Block] {
        self.blocks.get_or_init(|| match self.format {
            Format::Markdown => markdown_blocks(&self.source),
            Format::PlainText => plain_text_blocks(&self.source),
        })
    }

    pub(crate) fn apply(&mut self, edit: &Edit) -> Result<Option<Edit>, InvalidEdit> {
        let before = self.source.get(edit.range.clone()).ok_or(InvalidEdit)?;
        if before == edit.replacement {
            return Ok(None);
        }

        let inverse = Edit {
            range: edit.range.start..edit.range.start + edit.replacement.len(),
            replacement: before.to_owned(),
        };
        self.source
            .replace_range(edit.range.clone(), &edit.replacement);
        self.blocks.take();
        Ok(Some(inverse))
    }
}

fn markdown_blocks(source: &str) -> Vec<Block> {
    let mut roots = Vec::new();
    let mut open: Vec<(TagEnd, Block)> = Vec::new();
    for (event, range) in Parser::new(source).into_offset_iter() {
        let block = match event {
            Event::Start(tag) => {
                let end = tag.to_end();
                if let Some(kind) = markdown_kind(tag) {
                    open.push((
                        end,
                        Block {
                            kind,
                            source: range,
                            children: Vec::new(),
                        },
                    ));
                }
                continue;
            }
            Event::End(tag) if open.last().is_some_and(|(end, _)| *end == tag) => {
                open.pop().expect("closing an open block").1
            }
            Event::Rule => Block {
                kind: BlockKind::Raw,
                source: range,
                children: Vec::new(),
            },
            _ => continue,
        };
        match open.last_mut() {
            Some((_, parent)) => parent.children.push(block),
            None => roots.push(block),
        }
    }
    roots
}

fn markdown_kind(tag: Tag<'_>) -> Option<BlockKind> {
    Some(match tag {
        Tag::Paragraph => BlockKind::Paragraph,
        Tag::Heading { level, .. } => BlockKind::Heading { level: level as u8 },
        Tag::BlockQuote(_) => BlockKind::Quote,
        Tag::CodeBlock(code) => BlockKind::Code {
            info: match code {
                CodeBlockKind::Indented => None,
                CodeBlockKind::Fenced(info) => Some(info.into_string()),
            },
        },
        Tag::List(start) => BlockKind::List { start },
        Tag::Item => BlockKind::ListItem,
        Tag::Link {
            dest_url, title, ..
        } => BlockKind::Link {
            destination: dest_url.into_string(),
            title: title.into_string(),
        },
        Tag::HtmlBlock => BlockKind::Raw,
        _ => return None,
    })
}

fn plain_text_blocks(source: &str) -> Vec<Block> {
    let mut blocks = Vec::new();
    let mut lines = source.split_inclusive(['\r', '\n']).peekable();
    let mut offset = 0;
    let mut paragraph_start = None;
    while let Some(line) = lines.next() {
        let start = offset;
        offset += line.len();
        if line.ends_with('\r') && lines.next_if_eq(&"\n").is_some() {
            offset += 1;
        }
        if line
            .bytes()
            .all(|byte| matches!(byte, b' ' | b'\t' | b'\r' | b'\n'))
        {
            if let Some(paragraph_start) = paragraph_start.take() {
                blocks.push(paragraph(paragraph_start..start));
            }
        } else {
            paragraph_start.get_or_insert(start);
        }
    }
    if let Some(start) = paragraph_start {
        blocks.push(paragraph(start..offset));
    }
    blocks
}

fn paragraph(source: Range<usize>) -> Block {
    Block {
        kind: BlockKind::Paragraph,
        source,
        children: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_round_trip_preserves_source_and_nested_blocks() {
        let source = concat!(
            "Title\r\n=====\r\n\r\n",
            "A **[label][ref]** and \\*literal\\*.  \r\n",
            "Second line with 🦀.\r\n\r\n",
            "> 3. Parent\r\n",
            ">    - [Nested](./guide)\r\n\r\n",
            "~~~rust\r\n",
            "let x = 1;\r\n",
            "~~~\r\n\r\n",
            "[ref]: <https://example.com/a_(b)> \"Title\"\r\n\r\n",
            "<!-- preserved -->"
        );
        let doc = Document::import(Format::Markdown, source);
        assert_eq!(doc.format(), Format::Markdown);
        assert_eq!(doc.export(), source);

        let blocks = doc.blocks();
        assert_eq!(blocks.len(), 5);
        assert_eq!(blocks[0].kind, BlockKind::Heading { level: 1 });
        assert_eq!(blocks[1].kind, BlockKind::Paragraph);
        let reference = &blocks[1].children[0];
        assert_eq!(
            reference.kind,
            BlockKind::Link {
                destination: "https://example.com/a_(b)".into(),
                title: "Title".into(),
            }
        );
        assert_eq!(&source[reference.source.clone()], "[label][ref]");
        assert_eq!(blocks[2].kind, BlockKind::Quote);
        let list = &blocks[2].children[0];
        assert_eq!(list.kind, BlockKind::List { start: Some(3) });
        let item = &list.children[0];
        assert_eq!(item.kind, BlockKind::ListItem);
        let nested = &item.children[0];
        assert_eq!(nested.kind, BlockKind::List { start: None });
        let link = &nested.children[0].children[0];
        assert_eq!(&source[link.source.clone()], "[Nested](./guide)");
        assert_eq!(
            blocks[3].kind,
            BlockKind::Code {
                info: Some("rust".into())
            }
        );
        assert_eq!(blocks[4].kind, BlockKind::Raw);
    }

    #[test]
    fn plain_text_round_trip_preserves_blank_lines_and_literal_markup() {
        let source = "\r\n# literal\r\n[one](two)\r\n \t\r\n🦀 café\rnext\r\rtrailing";
        let doc = Document::import(Format::PlainText, source);
        assert_eq!(doc.format(), Format::PlainText);
        assert_eq!(doc.export(), source);
        let blocks = doc.blocks();
        assert!(blocks
            .iter()
            .all(|block| { block.kind == BlockKind::Paragraph && block.children.is_empty() }));
        let paragraphs: Vec<_> = blocks
            .iter()
            .map(|block| &source[block.source.clone()])
            .collect();
        assert_eq!(
            paragraphs,
            ["# literal\r\n[one](two)\r\n", "🦀 café\rnext\r", "trailing"]
        );
    }

    #[test]
    fn empty_and_whitespace_documents_round_trip_in_both_formats() {
        for format in [Format::Markdown, Format::PlainText] {
            for source in ["", " \t\r\n\n"] {
                let doc = Document::import(format, source);
                assert!(doc.blocks().is_empty());
                assert_eq!(doc.export(), source);
            }
        }
    }
}
