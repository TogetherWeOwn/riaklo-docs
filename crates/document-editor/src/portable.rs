//! Conversions for the editable Markdown source and portable downloads.

use std::{borrow::Cow, io, sync::LazyLock};

use ammonia::Builder;
use htmd::{options::Options, HtmlToMarkdownBuilder};
use pulldown_cmark::{html, Event, Parser, Tag, TagEnd};
use url::Url;

pub const MAX_DOCUMENT_BYTES: usize = 1_000_000;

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

    pub fn render(self, markdown: &str) -> io::Result<Cow<'_, str>> {
        match self {
            Self::Markdown => import_markdown(markdown),
            Self::Html => {
                let mut page = String::from(
                    "<!doctype html>\n<html><head><meta charset=\"utf-8\">\
                     <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; base-uri 'none'; form-action 'none'\">\
                     <title>Document</title></head><body>\n",
                );
                page.push_str(&render_html(markdown));
                page.push_str("</body></html>\n");
                Ok(page.into())
            }
            Self::Text => Ok(render_text(&import_markdown(markdown)?).into()),
        }
    }
}

pub fn import_html(source: &str) -> io::Result<String> {
    markdown_from_html(&SANITIZER.clean(source).to_string())
}

pub fn import_markdown(source: &str) -> io::Result<Cow<'_, str>> {
    let mut parser = Parser::new(source);
    if parser
        .reference_definitions()
        .iter()
        .any(|(_, link)| !safe_link(&link.dest))
        || parser.any(|event| !safe_event(&event))
    {
        Ok(markdown_from_html(&render_html(source))?.into())
    } else {
        Ok(Cow::Borrowed(source))
    }
}

fn markdown_from_html(html: &str) -> io::Result<String> {
    HtmlToMarkdownBuilder::new()
        .options(Options {
            bare_pre_as_code_block: true,
            preformatted_code: true,
            ..Options::default()
        })
        .build()
        .convert(html)
}

fn render_html(source: &str) -> String {
    let mut output = String::new();
    let mut safe = true;
    html::push_html(
        &mut output,
        Parser::new(source).inspect(|event| safe &= safe_event(event)),
    );
    if safe {
        output
    } else {
        SANITIZER.clean(&output).to_string()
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

fn render_text(source: &str) -> String {
    use std::fmt::Write as _;

    let mut output = String::new();
    let mut breaks = 0;
    let mut lists = Vec::new();
    for event in Parser::new(source) {
        match event {
            Event::Text(text) | Event::Code(text) => {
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
    output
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
