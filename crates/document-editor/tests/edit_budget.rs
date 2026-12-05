use document_editor::{Document, Edit, Editor, Format, Snapshot};
use std::time::{Duration, Instant};

#[test]
fn markdown_edit_and_tree_refresh_p95_on_one_megabyte() {
    const BYTES: usize = 1_000_000;
    const SAMPLES: usize = 40;
    const BUDGET: Duration = Duration::from_millis(50);

    let paragraph = format!(
        "A paragraph with **emphasis** and a [link](https://example.com). {}\n\n",
        "Additional text. ".repeat(24)
    );
    let section = format!(
        "## Section\n\n{}> A quote\n\n- A list item\n\n",
        paragraph.repeat(6)
    );
    let source = section.repeat(BYTES.div_ceil(section.len()))[..BYTES].to_owned();
    let mut editor = Editor::new(Snapshot::new(0, Document::import(Format::Markdown, source)));
    let blocks = editor.document().blocks().len();
    let offset = editor.document().export().find("A paragraph").unwrap();
    let heading = "### Inserted heading\n\n";

    let mut samples = [Duration::ZERO; SAMPLES];
    for (index, sample) in samples.iter_mut().enumerate() {
        let (end, replacement, block_count) = if index % 2 == 0 {
            (offset, heading, blocks + 1)
        } else {
            (offset + heading.len(), "", blocks)
        };
        let start = Instant::now();
        assert!(editor
            .edit(Edit {
                range: offset..end,
                replacement: replacement.into(),
            })
            .unwrap());
        assert_eq!(editor.document().blocks().len(), block_count);
        *sample = start.elapsed();
        assert_eq!(
            editor.document().export()[offset..].starts_with(heading),
            index % 2 == 0
        );
    }

    samples.sort_unstable();
    let p95 = samples[(SAMPLES * 95).div_ceil(100) - 1];
    eprintln!("1 MB Markdown edit + tree refresh p95: {p95:?}");
    assert!(
        p95 <= BUDGET,
        "1 MB Markdown edit p95 {p95:?} exceeded {BUDGET:?}"
    );
}
