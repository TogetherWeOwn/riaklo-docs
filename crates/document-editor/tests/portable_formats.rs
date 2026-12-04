use document_editor::portable::{
    import_html, import_markdown, ConversionError, Download, MAX_DOCUMENT_BYTES,
};
use std::time::{Duration, Instant};

const MARKDOWN: &str = "# Field notes\n\n**Café** and [a link](https://example.test/).\n\n> A quote\n\n4. First\n5. Second\n\n```\n<sample>\n```\n";

#[test]
fn markdown_and_html_round_trip() {
    let source = import_markdown(MARKDOWN).unwrap();
    assert_eq!(source, MARKDOWN);
    assert_eq!(Download::Markdown.render(&source).unwrap(), MARKDOWN);

    let html = Download::Html.render(&source).unwrap();
    assert!(html.contains("<h1>Field notes</h1>"));
    assert!(html.contains("<ol start=\"4\">"));
    assert!(html.contains("<pre><code>&lt;sample&gt;"));
    let imported = import_html(&html).unwrap();
    assert_eq!(Download::Html.render(&imported).unwrap(), html);

    let plain = Download::Text.render(&source).unwrap();
    assert!(plain.contains("Café and a link."));
    assert!(plain.contains("4. First\n5. Second"));
    assert!(plain.contains("<sample>"));
    assert!(!plain.contains("**") && !plain.contains("https://"));
}

#[test]
fn active_html_is_removed_on_import_and_on_download() {
    let source = concat!(
        "<h2 onclick=\"ignored\">Keep &amp; preserve</h2>",
        "<script>remove script</script><style>remove style</style>",
        "<svg><title>remove SVG</title></svg>",
        "<p><a href=\"javascript:ignored\" title=\"example\">Keep this label</a></p>",
        "<p><a href=\"https://example.test/\" onfocus=\"ignored\">Keep this link</a></p>",
        "<p>Example: &lt;b onfocus=ignored&gt;</p>"
    );
    let markdown = import_html(source).unwrap();
    let direct = format!("{source}\n\n[Another label][ref]\n\n[ref]: javascript:ignored\n");
    for candidate in [&*markdown, &*direct] {
        let html = Download::Html.render(candidate).unwrap();
        for unsafe_value in [
            "<script",
            "remove script",
            "remove style",
            "remove SVG",
            "onclick=",
            "javascript:",
        ] {
            assert!(!html.contains(unsafe_value), "{html}");
        }
        assert!(html.contains("<h2>Keep &amp; preserve</h2>"));
        assert!(html.contains("Keep this label"));
        assert!(html.contains("<a href=\"https://example.test/\">Keep this link</a>"));
        assert!(html.contains("&lt;b onfocus=ignored&gt;"));
        assert!(!html.contains("<b onfocus"));
    }

    let escaped = import_markdown(&direct).unwrap();
    assert_eq!(escaped, Download::Markdown.render(&direct).unwrap());
    assert_eq!(escaped, import_markdown(&escaped).unwrap());
    assert!(!escaped.contains("<script") && !escaped.contains("onclick="));
    let rendered = Download::Html.render(&escaped).unwrap();
    assert!(!rendered.contains("<script") && !rendered.contains("<a href=\"javascript:"));
}

#[test]
fn legacy_literal_content_and_safe_markdown_survive_download() {
    let source = "Replace <name> with your name.\nCost: 3 * 4 * 5\n1) first\n";
    assert_eq!(
        Download::Markdown.render(source).unwrap(),
        source.replace("<name>", "&lt;name&gt;")
    );
    let text = Download::Text.render(source).unwrap();
    assert!(text.contains("Replace <name> with your name.\nCost: 3 * 4 * 5"));
    assert!(text.ends_with("1. first\n"));

    let image =
        "Setext heading\n==============\n\n![description](https://example.test/image.png)\n";
    assert_eq!(Download::Markdown.render(image).unwrap(), image);
    assert!(Download::Text
        .render(image)
        .unwrap()
        .ends_with("description\n"));
}

#[test]
fn over_nested_documents_return_conversion_errors() {
    let nested_markdown = format!("{} text", ">".repeat(256));
    for format in [Download::Markdown, Download::Html, Download::Text] {
        assert_eq!(
            format.render(&nested_markdown),
            Err(ConversionError::TooDeep)
        );
    }
    assert_eq!(
        import_markdown(&nested_markdown),
        Err(ConversionError::TooDeep)
    );

    let nested_html = "<b><i><em><strong>x".repeat(128);
    assert_eq!(import_html(&nested_html), Err(ConversionError::TooDeep));
    assert!(import_html(&format!(
        "{}text{}",
        "<blockquote>".repeat(60),
        "</blockquote>".repeat(60)
    ))
    .is_ok());
}

#[test]
fn one_megabyte_export_p95() {
    const SAMPLES: usize = 25;
    const BUDGET: Duration = Duration::from_millis(100);
    let section = format!(
        "{MARKDOWN}\n{}\n\n",
        "More text, punctuation & spacing. ".repeat(48)
    );
    let padding = MAX_DOCUMENT_BYTES % section.len();
    let source = section.repeat(MAX_DOCUMENT_BYTES / section.len()) + &"x".repeat(padding);
    assert_eq!(source.len(), MAX_DOCUMENT_BYTES);
    for format in [Download::Markdown, Download::Html, Download::Text] {
        assert!(format.render(&source).unwrap().len() > MAX_DOCUMENT_BYTES / 2);
        let mut samples = [Duration::ZERO; SAMPLES];
        for sample in &mut samples {
            let start = Instant::now();
            let output = format.render(std::hint::black_box(&source)).unwrap();
            *sample = start.elapsed();
            std::hint::black_box(output);
        }
        samples.sort_unstable();
        let p95 = samples[(SAMPLES * 95).div_ceil(100) - 1];
        eprintln!("1 MB {format:?} export p95 over {SAMPLES} samples: {p95:?}");
        assert!(
            p95 <= BUDGET,
            "1 MB {format:?} export p95 {p95:?} exceeded {BUDGET:?}"
        );
    }
}
