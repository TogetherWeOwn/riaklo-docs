//! Conversions for the editable Markdown source and portable downloads.

use std::{borrow::Cow, fmt::Write, ops::Range, sync::LazyLock};

use ammonia::Builder;
use htmd::{options::Options, HtmlToMarkdownBuilder};
use pulldown_cmark::{html, Event, Parser, Tag, TagEnd};
use url::Url;

pub const MAX_DOCUMENT_BYTES: usize = 1_000_000;
const MAX_NESTING: usize = 100;

const LINK_SCHEMES: [&str; 3] = ["http", "https", "mailto"];

static SANITIZER: LazyLock<Builder<'static>> = LazyLock::new(|| {
    let mut builder = Builder::new();
    builder
        .tags(
            [
                "a",
                "b",
                "blockquote",
                "br",
                "code",
                "div",
                "em",
                "h1",
                "h2",
                "h3",
                "h4",
                "h5",
                "h6",
                "hr",
                "i",
                "li",
                "ol",
                "p",
                "pre",
                "strong",
                "ul",
            ]
            .into_iter()
            .collect(),
        )
        .clean_content_tags(
            [
                "iframe", "math", "noscript", "object", "script", "style", "svg", "template",
                "textarea", "title",
            ]
            .into_iter()
            .collect(),
        )
        .generic_attributes(Default::default())
        .tag_attributes(
            [
                ("a", ["href", "title"].into_iter().collect()),
                ("ol", ["start"].into_iter().collect()),
            ]
            .into_iter()
            .collect(),
        )
        .url_schemes(LINK_SCHEMES.into_iter().collect())
        .link_rel(None);
    builder
});

static RELATIVE_LINK_BASE: LazyLock<Url> =
    LazyLock::new(|| Url::parse("https://example.invalid/").expect("fixed URL"));

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ConversionError {
    TooDeep,
    InvalidHtml,
}

#[derive(Default)]
struct Depth(usize);

impl Depth {
    fn track(&mut self, event: &Event<'_>) -> Result<(), ConversionError> {
        match event {
            Event::Start(_) => self.0 += 1,
            Event::End(_) => self.0 -= 1,
            _ => {}
        }
        if self.0 > MAX_NESTING {
            return Err(ConversionError::TooDeep);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Download {
    Markdown,
    Html,
    Text,
}

impl Download {
    pub fn from_extension(extension: &str) -> Option<Self> {
        match extension {
            "md" => Some(Self::Markdown),
            "html" => Some(Self::Html),
            "txt" => Some(Self::Text),
            _ => None,
        }
    }

    pub fn render(self, markdown: &str) -> Result<Cow<'_, str>, ConversionError> {
        match self {
            Self::Markdown => import_markdown(markdown),
            Self::Html => {
                let mut page = String::from(
                    "<!doctype html>\n<html><head><meta charset=\"utf-8\">\
                     <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; base-uri 'none'; form-action 'none'\">\
                     <title>Document</title></head><body>\n",
                );
                page.push_str(&render_html(markdown)?);
                page.push_str("</body></html>\n");
                Ok(page.into())
            }
            Self::Text => Ok(render_text(markdown)?.into()),
        }
    }
}

pub fn import_html(source: &str) -> Result<String, ConversionError> {
    let html = SANITIZER.clean(source).to_string();
    let converter = HtmlToMarkdownBuilder::new()
        .options(Options {
            bare_pre_as_code_block: true,
            preformatted_code: true,
            ..Options::default()
        })
        .build();
    let tree = converter
        .html_to_tree(&html)
        .map_err(|_| ConversionError::InvalidHtml)?;
    // Inspect the same parsed tree the recursive converter will walk, including
    // nesting introduced by HTML parsing of malformed input.
    let mut pending = vec![(tree.root(), 0)];
    while let Some((node, depth)) = pending.pop() {
        if depth > MAX_NESTING {
            return Err(ConversionError::TooDeep);
        }
        if let Some(sibling) = node.next_sibling() {
            pending.push((sibling, depth));
        }
        if let Some(child) = node.first_child() {
            pending.push((child, depth + 1));
        }
    }
    let markdown = converter
        .convert(&tree)
        .map_err(|_| ConversionError::InvalidHtml)?;
    check_markdown_depth(&markdown)?;
    Ok(markdown)
}

pub fn check_markdown_depth(source: &str) -> Result<(), ConversionError> {
    let mut depth = Depth::default();
    for event in Parser::new(source) {
        depth.track(&event)?;
    }
    Ok(())
}

pub fn import_markdown(source: &str) -> Result<Cow<'_, str>, ConversionError> {
    let parser = Parser::new(source);
    let mut literal: Vec<Range<usize>> = parser
        .reference_definitions()
        .iter()
        .filter(|(_, link)| !safe_link(&link.dest))
        .map(|(_, link)| link.span.clone())
        .collect();
    let mut depth = Depth::default();
    for (event, range) in parser.into_offset_iter() {
        depth.track(&event)?;
        match event {
            Event::Html(_) | Event::InlineHtml(_) => literal.push(range),
            Event::Start(Tag::Link { dest_url, .. } | Tag::Image { dest_url, .. })
                if !safe_link(&dest_url) =>
            {
                literal.push(range)
            }
            _ => {}
        }
    }
    if literal.is_empty() {
        return Ok(Cow::Borrowed(source));
    }

    // Only escape the original syntax that could render as active markup.
    // Leave the surrounding source, spacing and safe images intact.
    literal.sort_unstable_by_key(|range| range.start);
    let mut output = String::with_capacity(source.len());
    let mut cursor = 0;
    for range in literal {
        if range.start > cursor {
            output.push_str(&source[cursor..range.start]);
        }
        if range.end > cursor {
            for character in source[cursor.max(range.start)..range.end].chars() {
                match character {
                    '<' => output.push_str("&lt;"),
                    '>' => output.push_str("&gt;"),
                    c if c.is_ascii_punctuation() => {
                        let _ = write!(output, "&#{};", c as u32);
                    }
                    c => output.push(c),
                }
            }
            cursor = range.end;
        }
    }
    output.push_str(&source[cursor..]);
    Ok(output.into())
}

fn render_html(source: &str) -> Result<String, ConversionError> {
    let mut output = String::new();
    let mut safe = true;
    let mut depth = Depth::default();
    html::push_html(
        &mut output,
        Parser::new(source)
            .take_while(|event| depth.track(event).is_ok())
            .inspect(|event| safe &= safe_event(event)),
    );
    if depth.0 > MAX_NESTING {
        return Err(ConversionError::TooDeep);
    }
    if safe {
        Ok(output)
    } else {
        Ok(SANITIZER.clean(&output).to_string())
    }
}

fn safe_event(event: &Event<'_>) -> bool {
    match event {
        Event::Html(_) | Event::InlineHtml(_) | Event::Start(Tag::Image { .. }) => false,
        Event::Start(Tag::Link { dest_url, .. }) => safe_link(dest_url),
        _ => true,
    }
}

fn safe_link(destination: &str) -> bool {
    RELATIVE_LINK_BASE
        .join(destination)
        .is_ok_and(|url| LINK_SCHEMES.contains(&url.scheme()))
}

fn render_text(source: &str) -> Result<String, ConversionError> {
    let mut output = String::new();
    let mut breaks = 0;
    let mut lists = Vec::new();
    let mut depth = Depth::default();
    for event in Parser::new(source) {
        depth.track(&event)?;
        match event {
            Event::Text(text) | Event::Code(text) | Event::Html(text) | Event::InlineHtml(text) => {
                separate(&mut output, breaks);
                output.push_str(&text);
                breaks = 0;
            }
            Event::SoftBreak | Event::HardBreak => breaks = 1,
            Event::Start(Tag::List(start)) => lists.push(start),
            Event::Start(Tag::Item) => {
                separate(&mut output, 1);
                for _ in 1..lists.len() {
                    output.push_str("  ");
                }
                if let Some(Some(number)) = lists.last_mut() {
                    let _ = write!(output, "{number}. ");
                    *number = number.saturating_add(1);
                } else {
                    output.push_str("- ");
                }
                breaks = 0;
            }
            Event::End(TagEnd::List(_)) => {
                lists.pop();
                breaks = 2;
            }
            Event::End(
                TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::CodeBlock | TagEnd::BlockQuote(_),
            )
            | Event::Rule => breaks = 2,
            _ => {}
        }
    }
    if source.ends_with('\n') && !output.is_empty() && !output.ends_with('\n') {
        output.push('\n');
    }
    Ok(output)
}

fn separate(output: &mut String, breaks: usize) {
    if !output.is_empty() {
        let trailing = output
            .bytes()
            .rev()
            .take_while(|byte| *byte == b'\n')
            .take(2)
            .count();
        for _ in trailing..breaks {
            output.push('\n');
        }
    }
}
