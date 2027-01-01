//! Shared hashing / EPUB content identity / edition install commands.
//! Pure Rust, no platform cfg, no sync engine or Drive code.

use serde::{Deserialize, Serialize};
use tauri::Manager;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use unicode_normalization::UnicodeNormalization;

pub(crate) const MIN_CHAPTER_CHARS: usize = 40;
pub(crate) const MIN_BOOK_CHARS: usize = 200;
const BUFFER_SIZE: usize = 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChapterFingerprintDto {
    pub index: usize,
    pub href: String,
    pub text_hash: String,
    pub char_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContentIdentityDto {
    pub scheme: String,
    pub normalizer_version: u32,
    pub spine_count: usize,
    pub chapters: Vec<ChapterFingerprintDto>,
    pub chapter_set_digest: String,
    pub text_digest: String,
    pub total_chars: usize,
    pub strong: bool,
    pub computed_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IdentityHintsDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub isbn10: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub isbn13: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publisher: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_file_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EpubIdentityDto {
    pub book_id: String,
    pub file_hash: String,
    pub size: u64,
    pub content: ContentIdentityDto,
    pub hints: IdentityHintsDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileDigestDto {
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VerifyEditionDto {
    pub ok: bool,
    pub size: u64,
    pub sha256: String,
}

/* ================= id validation ================= */

#[allow(dead_code)]
pub(crate) fn validate_book_id_strict(id: &str) -> Result<(), String> {
    let ok = id.len() == 35
        && id.starts_with("bk_")
        && id[3..].bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
    if ok { Ok(()) } else { Err(format!("无效的同步 bookId：{id}")) }
}

pub(crate) fn validate_file_hash(hash: &str) -> Result<(), String> {
    let ok = hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
    if ok { Ok(()) } else { Err(format!("无效的 fileHash：{hash}")) }
}

#[allow(dead_code)]
pub(crate) fn validate_device_id(device: &str) -> Result<(), String> {
    let rest = device.strip_prefix("dev_").ok_or_else(|| format!("无效的 deviceId：{device}"))?;
    let ok = rest.len() == 36 && rest.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    if ok { Ok(()) } else { Err(format!("无效的 deviceId：{device}")) }
}

/* ================= hashing / normalization ================= */

pub(crate) fn sha256_hex_str(value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(value.as_bytes());
    let digest = hasher.finalize();
    hex_lower(&digest)
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub(crate) fn is_format_char(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}'
            | '\u{0600}'..='\u{0605}'
            | '\u{061C}'
            | '\u{06DD}'
            | '\u{070F}'
            | '\u{0890}'..='\u{0891}'
            | '\u{08E2}'
            | '\u{180E}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{206F}'
            | '\u{FEFF}'
            | '\u{FFF9}'..='\u{FFFB}'
            | '\u{110BD}'
            | '\u{110CD}'
            | '\u{13430}'..='\u{1343F}'
            | '\u{1BCA0}'..='\u{1BCA3}'
            | '\u{1D173}'..='\u{1D17A}'
            | '\u{E0001}'
            | '\u{E0020}'..='\u{E007F}'
    )
}

/// Must match TS normalizeForMatch exactly: NFKC -> strip Cf -> collapse whitespace -> strip Cc -> trim.
pub(crate) fn normalize_for_match(input: &str) -> String {
    let mut out = String::new();
    let mut pending_space = false;
    for ch in input.nfkc() {
        if is_format_char(ch) {
            continue;
        }
        if ch.is_whitespace() {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if ch.is_control() {
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    out
}

pub(crate) fn normalize_for_chapter_hash(input: &str) -> String {
    normalize_for_match(input)
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect()
}

pub(crate) fn chapter_text_hash(visible_text: &str) -> (String, usize) {
    let normalized = normalize_for_chapter_hash(visible_text);
    let char_count = normalized.chars().count();
    let hash = sha256_hex_str(&format!("tv:chapter-text:v1\n{normalized}"));
    (hash, char_count)
}

pub(crate) fn build_content_identity(chapters: Vec<ChapterFingerprintDto>, spine_count: usize) -> ContentIdentityDto {
    let mut significant: Vec<(usize, String)> = chapters
        .iter()
        .filter(|c| c.char_count >= MIN_CHAPTER_CHARS)
        .map(|c| (c.char_count, format!("{}:{}", c.char_count, c.text_hash)))
        .collect();
    significant.sort_by(|a, b| a.1.cmp(&b.1));
    let chapter_set_digest = sha256_hex_str(&format!(
        "tv:chapter-set:v1\n{}",
        significant.iter().map(|(_, s)| s.as_str()).collect::<Vec<_>>().join("\n")
    ));
    let text_digest = sha256_hex_str(&format!(
        "tv:text:v1\n{}",
        chapters
            .iter()
            .map(|c| format!("{}:{}:{}", c.index, c.char_count, c.text_hash))
            .collect::<Vec<_>>()
            .join("\n")
    ));
    let total_chars = chapters.iter().map(|c| c.char_count).sum::<usize>();
    let strong_chars = chapters.iter().filter(|c| c.char_count >= MIN_CHAPTER_CHARS).map(|c| c.char_count).sum::<usize>();
    let strong = significant.len() > 0 && strong_chars >= MIN_BOOK_CHARS;
    ContentIdentityDto {
        scheme: "epub-text-v1".to_string(),
        normalizer_version: 1,
        spine_count,
        chapters,
        chapter_set_digest,
        text_digest,
        total_chars,
        strong,
        computed_at: 0,
    }
}

pub(crate) fn book_id_from_identity(file_hash: &str, content: &ContentIdentityDto) -> String {
    let suffix = if content.strong {
        format!("text:{}", content.chapter_set_digest)
    } else {
        format!("file:{file_hash}")
    };
    let digest = sha256_hex_str(&format!("tv:book-id:v1\n{suffix}"));
    format!("bk_{}", &digest[..32])
}

/* ================= ISBN / hints ================= */

pub(crate) fn normalize_isbn(raw: &str) -> (Option<String>, Option<String>) {
    let cleaned: String = raw
        .to_uppercase()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect();
    let bytes = cleaned.as_bytes();
    if bytes.len() == 10 && bytes[..9].iter().all(|b| b.is_ascii_digit()) && (bytes[9].is_ascii_digit() || bytes[9] == b'X') {
        let mut sum = 0usize;
        for (i, b) in bytes.iter().enumerate() {
            let n = if *b == b'X' { 10 } else { (b - b'0') as usize };
            sum += n * (10 - i);
        }
        if sum % 11 != 0 {
            return (None, None);
        }
        if let Ok(core) = std::str::from_utf8(&bytes[..9]) {
            let core13 = format!("978{core}");
            let mut s = 0usize;
            for (i, ch) in core13.bytes().enumerate() {
                let d = (ch - b'0') as usize;
                s += d * if i % 2 == 0 { 1 } else { 3 };
            }
            let check = (10 - (s % 10)) % 10;
            return (Some(cleaned.clone()), Some(format!("{core13}{check}")));
        }
    }
    if bytes.len() == 13 && bytes.iter().all(|b| b.is_ascii_digit()) {
        let mut s = 0usize;
        for (i, b) in bytes[..12].iter().enumerate() {
            let d = (b - b'0') as usize;
            s += d * if i % 2 == 0 { 1 } else { 3 };
        }
        let check = (10 - (s % 10)) % 10;
        if check == (bytes[12] - b'0') as usize {
            return (None, Some(cleaned));
        }
    }
    (None, None)
}

/* ================= XML helpers ================= */

fn local_name(name: &str) -> String {
    name.rsplit(':').next().unwrap_or(name).to_string()
}

fn decode_named_entity(name: &str) -> String {
    match name {
        "amp" => "&".to_string(),
        "lt" => "<".to_string(),
        "gt" => ">".to_string(),
        "quot" => "\"".to_string(),
        "apos" => "'".to_string(),
        "nbsp" => "\u{00A0}".to_string(),
        "mdash" => "\u{2014}".to_string(),
        "ndash" => "\u{2013}".to_string(),
        "hellip" => "\u{2026}".to_string(),
        "lsquo" => "\u{2018}".to_string(),
        "rsquo" => "\u{2019}".to_string(),
        "ldquo" => "\u{201C}".to_string(),
        "rdquo" => "\u{201D}".to_string(),
        "copy" => "\u{00A9}".to_string(),
        "reg" => "\u{00AE}".to_string(),
        "trade" => "\u{2122}".to_string(),
        "middot" => "\u{00B7}".to_string(),
        "bull" => "\u{2022}".to_string(),
        "deg" => "\u{00B0}".to_string(),
        "laquo" => "\u{00AB}".to_string(),
        "raquo" => "\u{00BB}".to_string(),
        "times" => "\u{00D7}".to_string(),
        "divide" => "\u{00F7}".to_string(),
        "shy" => "\u{00AD}".to_string(),
        "zwj" => "\u{200D}".to_string(),
        "zwnj" => "\u{200C}".to_string(),
        "ensp" => "\u{2002}".to_string(),
        "emsp" => "\u{2003}".to_string(),
        "thinsp" => "\u{2009}".to_string(),
        _ => format!("&{name};"),
    }
}

pub(crate) fn decode_entities_str(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] != '&' {
            out.push(chars[i]);
            i += 1;
            continue;
        }
        let mut end = i + 1;
        while end < chars.len() && end - i <= 32 && chars[end] != ';' && !chars[end].is_whitespace() {
            end += 1;
        }
        if end < chars.len() && chars[end] == ';' {
            let body: String = chars[i + 1..end].iter().collect();
            if let Some(rest) = body.strip_prefix("#x").or_else(|| body.strip_prefix("#X")) {
                if let Ok(cp) = u32::from_str_radix(rest, 16) {
                    if let Some(ch) = char::from_u32(cp) {
                        out.push(ch);
                        i = end + 1;
                        continue;
                    }
                }
            } else if let Some(rest) = body.strip_prefix('#') {
                if let Ok(cp) = rest.parse::<u32>() {
                    if let Some(ch) = char::from_u32(cp) {
                        out.push(ch);
                        i = end + 1;
                        continue;
                    }
                }
            } else if body.chars().all(|c| c.is_ascii_alphanumeric()) {
                out.push_str(&decode_named_entity(&body));
                i = end + 1;
                continue;
            }
        }
        out.push('&');
        i += 1;
    }
    out
}

fn is_block(name: &str) -> bool {
    matches!(
        name,
        "p" | "div" | "li" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "blockquote"
            | "pre" | "td" | "th" | "tr" | "section" | "article" | "header" | "footer"
            | "aside" | "figure" | "figcaption" | "dt" | "dd" | "br"
    )
}

fn is_skip_tag(name: &str) -> bool {
    matches!(name, "head" | "script" | "style" | "noscript" | "template" | "nav" | "rt" | "rp")
}

fn element_should_skip(name: &str, attrs: &HashMap<String, String>) -> bool {
    if is_skip_tag(name) {
        return true;
    }
    if attrs.contains_key("hidden") {
        return true;
    }
    if attrs.get("aria-hidden").map(|v| v.trim().eq_ignore_ascii_case("true")).unwrap_or(false) {
        return true;
    }
    if let Some(style) = attrs.get("style") {
        let compact: String = style.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_ascii_lowercase();
        if compact.contains("display:none") {
            return true;
        }
    }
    false
}

fn push_space(out: &mut String) {
    if !out.is_empty() && !out.ends_with(' ') {
        out.push(' ');
    }
}

fn attrs_of(e: &quick_xml::events::BytesStart<'_>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for attr in e.attributes().with_checks(false).flatten() {
        let key = local_name(attr.key.as_ref());
        let value = decode_entities_str(&attr.value);
        map.insert(key, value);
    }
    map
}

fn visible_text_from_xml(input: &str) -> Result<String, String> {
    use quick_xml::events::Event;
    use quick_xml::Reader;

    let mut reader = Reader::from_str(input);
    let mut out = String::new();
    let mut skip_stack: Vec<bool> = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = local_name(e.name().as_ref());
                let attrs = attrs_of(&e);
                let parent_skip = *skip_stack.last().unwrap_or(&false);
                let skip = parent_skip || element_should_skip(&name, &attrs);
                if !skip && is_block(&name) {
                    push_space(&mut out);
                }
                skip_stack.push(skip);
            }
            Ok(Event::Empty(e)) => {
                let name = local_name(e.name().as_ref());
                let attrs = attrs_of(&e);
                let parent_skip = *skip_stack.last().unwrap_or(&false);
                let skip = parent_skip || element_should_skip(&name, &attrs);
                if !skip && is_block(&name) {
                    push_space(&mut out);
                }
            }
            Ok(Event::End(e)) => {
                let name = local_name(e.name().as_ref());
                let skip = skip_stack.pop().unwrap_or(false);
                if !skip && is_block(&name) {
                    push_space(&mut out);
                }
            }
            Ok(Event::Text(e)) => {
                if !*skip_stack.last().unwrap_or(&false) {
                    out.push_str(&e.into_inner());
                }
            }
            Ok(Event::CData(e)) => {
                if !*skip_stack.last().unwrap_or(&false) {
                    out.push_str(&e.into_inner());
                }
            }
            Ok(Event::GeneralRef(e)) => {
                if !*skip_stack.last().unwrap_or(&false) {
                    match e.resolve_char_ref() {
                        Ok(Some(ch)) => out.push(ch),
                        _ => {
                            let name = e.into_inner();
                            out.push_str(&decode_named_entity(name.as_ref()));
                        }
                    }
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(err) => return Err(format!("XML 解析失败：{err}")),
        }
    }
    Ok(out)
}

/// Fallback for malformed XHTML: strip comments/script/style and tags, decode entities, keep block spaces.
fn visible_text_fallback(input: &str) -> String {
    let mut out = String::new();
    let bytes: Vec<char> = input.chars().collect();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == '<' {
            if i + 3 < bytes.len() && bytes[i + 1] == '!' && bytes[i + 2] == '-' && bytes[i + 3] == '-' {
                let mut j = i + 4;
                while j + 2 < bytes.len() && !(bytes[j] == '-' && bytes[j + 1] == '-' && bytes[j + 2] == '>') {
                    j += 1;
                }
                i = (j + 3).min(bytes.len());
                continue;
            }
            let mut j = i + 1;
            let mut closing = false;
            if j < bytes.len() && bytes[j] == '/' {
                closing = true;
                j += 1;
            }
            let mut tag = String::new();
            while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == ':' || bytes[j] == '-' || bytes[j] == '_') {
                tag.push(bytes[j]);
                j += 1;
            }
            let tag_lower = tag.to_ascii_lowercase();
            let tag_local = local_name(&tag_lower);
            if !closing && matches!(tag_local.as_str(), "script" | "style" | "head" | "template") {
                // skip to matching closing tag
                let close = format!("</{}", tag_lower);
                let mut k = j;
                let mut found = None;
                while k + close.len() <= bytes.len() {
                    let slice: String = bytes[k..k + close.len()].iter().collect::<String>().to_ascii_lowercase();
                    if slice == close {
                        found = Some(k);
                        break;
                    }
                    k += 1;
                }
                if let Some(pos) = found {
                    let end = bytes[pos..].iter().position(|c| *c == '>').map(|p| pos + p + 1).unwrap_or(bytes.len());
                    i = end;
                    continue;
                }
            }
            while j < bytes.len() && bytes[j] != '>' {
                j += 1;
            }
            if j < bytes.len() { j += 1; }
            if is_block(&tag_local) {
                push_space(&mut out);
            }
            i = j;
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i] != '<' {
            i += 1;
        }
        let text: String = bytes[start..i].iter().collect();
        out.push_str(&decode_entities_str(&text));
    }
    out
}

pub(crate) fn extract_visible_text(xhtml: &str) -> String {
    match visible_text_from_xml(xhtml) {
        Ok(text) => text,
        Err(_) => visible_text_fallback(xhtml),
    }
}

/* ================= EPUB parsing ================= */

fn decode_xml_bytes(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (text, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        return text.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (text, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
        return text.into_owned();
    }
    let prefix_len = bytes.len().min(256);
    let prefix = String::from_utf8_lossy(&bytes[..prefix_len]);
    if let Some(lower) = prefix.find("encoding") {
        let after = &prefix[lower + "encoding".len()..];
        if let Some(eq) = after.find('=') {
            let after_eq = after[eq + 1..].trim_start();
            let quote = after_eq.chars().next().unwrap_or('"');
            if quote == '"' || quote == '\'' {
                if let Some(end) = after_eq[1..].find(quote) {
                    let label = &after_eq[1..1 + end];
                    if let Some(enc) = encoding_rs::Encoding::for_label(label.trim().as_bytes()) {
                        let (text, _, _) = enc.decode(bytes);
                        return text.into_owned();
                    }
                }
            }
        }
    }
    String::from_utf8_lossy(bytes).into_owned()
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn normalize_zip_path(base_dir: &str, href: &str) -> String {
    let decoded = percent_decode(href.split('#').next().unwrap_or(href).split('?').next().unwrap_or(""));
    let decoded = decoded.replace('\\', "/");
    let mut parts: Vec<String> = Vec::new();
    if !decoded.starts_with('/') {
        for seg in base_dir.split('/') {
            if !seg.is_empty() { parts.push(seg.to_string()); }
        }
    }
    for seg in decoded.split('/') {
        match seg {
            "" | "." => {}
            ".." => { parts.pop(); }
            other => parts.push(other.to_string()),
        }
    }
    parts.join("/")
}

fn dir_of(path: &str) -> String {
    path.rsplit_once('/').map(|(dir, _)| dir.to_string()).unwrap_or_default()
}

fn read_zip_entry(archive: &mut zip::ZipArchive<File>, name: &str) -> Result<Option<Vec<u8>>, String> {
    let names: Vec<String> = archive.file_names().map(|s| s.to_string()).collect();
    let found = if names.iter().any(|n| n == name) {
        Some(name.to_string())
    } else {
        names.iter().find(|n| n.eq_ignore_ascii_case(name)).cloned()
    };
    let Some(entry_name) = found else { return Ok(None); };
    let mut entry = archive
        .by_name(&entry_name)
        .map_err(|e| format!("读取 EPUB 条目失败 {entry_name}: {e}"))?;
    let mut buf = Vec::new();
    entry
        .read_to_end(&mut buf)
        .map_err(|e| format!("解压 EPUB 条目失败 {entry_name}: {e}"))?;
    Ok(Some(buf))
}

#[derive(Debug, Clone)]
struct ManifestItem {
    href: String,
}

#[derive(Debug, Default)]
struct OpfData {
    manifest: HashMap<String, ManifestItem>,
    spine: Vec<String>,
    title: Option<String>,
    creators: Vec<String>,
    language: Option<String>,
    publisher: Option<String>,
    identifiers: Vec<String>,
}

fn parse_opf(xml: &str) -> Result<OpfData, String> {
    use quick_xml::events::Event;
    use quick_xml::Reader;
    let mut reader = Reader::from_str(xml);
    let mut data = OpfData::default();
    let mut current_meta: Option<String> = None;
    let mut current_text = String::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = local_name(e.name().as_ref());
                let attrs = attrs_of(&e);
                match name.as_str() {
                    "item" => {
                        if let (Some(id), Some(href)) = (attrs.get("id"), attrs.get("href")) {
                            data.manifest.insert(
                                id.clone(),
                                ManifestItem { href: href.clone() },
                            );
                        }
                    }
                    "itemref" => {
                        if let Some(idref) = attrs.get("idref") {
                            data.spine.push(idref.clone());
                        }
                    }
                    "title" | "creator" | "language" | "publisher" | "identifier" => {
                        current_meta = Some(name);
                        current_text.clear();
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let name = local_name(e.name().as_ref());
                let attrs = attrs_of(&e);
                match name.as_str() {
                    "item" => {
                        if let (Some(id), Some(href)) = (attrs.get("id"), attrs.get("href")) {
                            data.manifest.insert(
                                id.clone(),
                                ManifestItem { href: href.clone() },
                            );
                        }
                    }
                    "itemref" => {
                        if let Some(idref) = attrs.get("idref") {
                            data.spine.push(idref.clone());
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(e)) => {
                let name = local_name(e.name().as_ref());
                if current_meta.as_deref() == Some(name.as_str()) {
                    let value = decode_entities_str(current_text.trim());
                    if !value.is_empty() {
                        match name.as_str() {
                            "title" => {
                                if data.title.is_none() { data.title = Some(value); }
                            }
                            "creator" => data.creators.push(value),
                            "language" => {
                                if data.language.is_none() { data.language = Some(value); }
                            }
                            "publisher" => {
                                if data.publisher.is_none() { data.publisher = Some(value); }
                            }
                            "identifier" => data.identifiers.push(value),
                            _ => {}
                        }
                    }
                    current_meta = None;
                    current_text.clear();
                }
            }
            Ok(Event::Text(e)) => {
                if current_meta.is_some() {
                    current_text.push_str(&e.into_inner());
                }
            }
            Ok(Event::CData(e)) => {
                if current_meta.is_some() {
                    current_text.push_str(&e.into_inner());
                }
            }
            Ok(Event::GeneralRef(e)) => {
                if current_meta.is_some() {
                    match e.resolve_char_ref() {
                        Ok(Some(ch)) => current_text.push(ch),
                        _ => {
                            let name = e.into_inner();
                            current_text.push_str(&decode_named_entity(name.as_ref()));
                        }
                    }
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(err) => return Err(format!("OPF 解析失败：{err}")),
        }
    }
    Ok(data)
}

fn find_rootfile(container_xml: &str) -> Result<String, String> {
    use quick_xml::events::Event;
    use quick_xml::Reader;
    let mut reader = Reader::from_str(container_xml);
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                let name = local_name(e.name().as_ref());
                if name == "rootfile" {
                    let attrs = attrs_of(&e);
                    if let Some(path) = attrs.get("full-path") {
                        if !path.trim().is_empty() {
                            return Ok(path.trim().to_string());
                        }
                    }
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(err) => return Err(format!("container.xml 解析失败：{err}")),
        }
    }
    Err("EPUB 缺少 container.xml rootfile".to_string())
}

pub(crate) fn compute_epub_identity_from_archive(
    archive: &mut zip::ZipArchive<File>,
    file_hash: &str,
    size: u64,
    source_file_name: Option<String>,
) -> Result<EpubIdentityDto, String> {
    let container = read_zip_entry(archive, "META-INF/container.xml")?
        .ok_or_else(|| "EPUB 缺少 META-INF/container.xml".to_string())?;
    let container_xml = decode_xml_bytes(&container);
    let opf_path = find_rootfile(&container_xml)?;
    let opf_bytes = read_zip_entry(archive, &opf_path)?
        .ok_or_else(|| format!("EPUB 缺少 OPF：{opf_path}"))?;
    let opf_xml = decode_xml_bytes(&opf_bytes);
    let opf = parse_opf(&opf_xml)?;
    if opf.spine.is_empty() {
        return Err("EPUB OPF 缺少 spine".to_string());
    }
    let opf_dir = dir_of(&opf_path);
    let mut chapters: Vec<ChapterFingerprintDto> = Vec::new();
    for (index, idref) in opf.spine.iter().enumerate() {
        let href_for_fp = opf
            .manifest
            .get(idref)
            .map(|item| item.href.clone())
            .unwrap_or_default();
        let full_path = normalize_zip_path(&opf_dir, &href_for_fp);
        let text = match read_zip_entry(archive, &full_path)? {
            Some(bytes) => {
                let decoded = decode_xml_bytes(&bytes);
                extract_visible_text(&decoded)
            }
            None => String::new(),
        };
        let (text_hash, char_count) = chapter_text_hash(&text);
        chapters.push(ChapterFingerprintDto {
            index,
            href: href_for_fp,
            text_hash,
            char_count,
        });
    }
    let spine_count = opf.spine.len();
    let content = build_content_identity(chapters, spine_count);
    let mut hints = IdentityHintsDto {
        title: opf.title.filter(|s| !s.trim().is_empty()),
        author: {
            let joined = opf.creators.into_iter().filter(|s| !s.trim().is_empty()).collect::<Vec<_>>().join(", ");
            if joined.is_empty() { None } else { Some(joined) }
        },
        language: opf.language.filter(|s| !s.trim().is_empty()),
        publisher: opf.publisher.filter(|s| !s.trim().is_empty()),
        source_file_name,
        ..Default::default()
    };
    for ident in &opf.identifiers {
        let trimmed = ident.trim();
        let stripped = trimmed
            .strip_prefix("urn:isbn:")
            .or_else(|| trimmed.strip_prefix("URN:ISBN:"))
            .or_else(|| trimmed.strip_prefix("isbn:"))
            .or_else(|| trimmed.strip_prefix("ISBN:"))
            .unwrap_or(trimmed);
        let (isbn10, isbn13) = normalize_isbn(stripped);
        if hints.isbn13.is_none() && isbn13.is_some() {
            hints.isbn13 = isbn13;
        }
        if hints.isbn10.is_none() && isbn10.is_some() {
            hints.isbn10 = isbn10;
        }
    }
    let book_id = book_id_from_identity(file_hash, &content);
    Ok(EpubIdentityDto {
        book_id,
        file_hash: file_hash.to_string(),
        size,
        content,
        hints,
    })
}

/* ================= file hashing / install / verify ================= */

pub(crate) fn sha256_file_streaming(path: &str) -> Result<(String, u64), String> {
    let mut file = File::open(path).map_err(|e| format!("打开文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; BUFFER_SIZE];
    let mut size = 0u64;
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取文件失败：{e}"))?;
        if n == 0 { break; }
        hasher.update(&buf[..n]);
        size += n as u64;
    }
    Ok((hex_lower(&hasher.finalize()), size))
}

pub(crate) fn inspect_epub_impl(path: &str) -> Result<EpubIdentityDto, String> {
    let (file_hash, size) = sha256_file_streaming(path)?;
    let file = File::open(path).map_err(|e| format!("打开 EPUB 失败：{e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("EPUB ZIP 解析失败：{e}"))?;
    let source_name = Path::new(path).file_name().map(|s| s.to_string_lossy().into_owned());
    compute_epub_identity_from_archive(&mut archive, &file_hash, size, source_name)
}

static TEMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn temp_suffix() -> String {
    let n = TEMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}.{}.{}", std::process::id(), nanos, n)
}

fn copy_with_hash(src: &Path, dest: &Path) -> Result<(String, u64), String> {
    let mut input = File::open(src).map_err(|e| format!("打开源文件失败：{e}"))?;
    let mut output = File::create(dest).map_err(|e| format!("创建临时文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; BUFFER_SIZE];
    let mut size = 0u64;
    loop {
        let n = input.read(&mut buf).map_err(|e| format!("读取源文件失败：{e}"))?;
        if n == 0 { break; }
        output.write_all(&buf[..n]).map_err(|e| format!("写入临时文件失败：{e}"))?;
        hasher.update(&buf[..n]);
        size += n as u64;
    }
    output.flush().map_err(|e| format!("写入临时文件失败：{e}"))?;
    Ok((hex_lower(&hasher.finalize()), size))
}

fn validate_install_dest_books_root(app_data_dir: &str, dest_books_root: &str) -> Result<PathBuf, String> {
    let app_raw = Path::new(app_data_dir);
    std::fs::create_dir_all(app_raw).map_err(|e| format!("创建应用数据目录失败：{e}"))?;
    let app_canon = std::fs::canonicalize(app_raw).map_err(|e| format!("无法解析应用数据目录：{e}"))?;
    let dest_raw = Path::new(dest_books_root);
    let dest_abs = if dest_raw.is_absolute() {
        dest_raw.to_path_buf()
    } else {
        app_canon.join(dest_raw)
    };
    if dest_abs.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err("destBooksRoot 不能包含 .. 路径段".to_string());
    }
    let check_name = |candidate: &Path| -> Result<(), String> {
        let name = candidate.file_name().and_then(|s| s.to_str())
            .ok_or_else(|| "destBooksRoot 名称非法".to_string())?;
        if name == "books" {
            return Ok(());
        }
        if let Some(rest) = name.strip_prefix("books.stage.") {
            let valid_rest = !rest.is_empty()
                && rest != "."
                && rest != ".."
                && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.');
            if valid_rest {
                return Ok(());
            }
        }
        Err(format!("destBooksRoot 只允许 appDataDir/books 或 appDataDir/books.stage.<id>：{}", candidate.display()))
    };
    let check_allowed = |candidate: &Path| -> Result<(), String> {
        let parent = candidate.parent().ok_or_else(|| "destBooksRoot 缺少父目录".to_string())?;
        if parent != app_canon.as_path() {
            return Err(format!("destBooksRoot 必须位于 appDataDir 内：{}", candidate.display()));
        }
        check_name(candidate)
    };
    if dest_abs.exists() {
        let canon = std::fs::canonicalize(&dest_abs).map_err(|e| format!("无法解析 destBooksRoot：{e}"))?;
        if !canon.is_dir() {
            return Err(format!("destBooksRoot 不是目录：{}", canon.display()));
        }
        check_allowed(&canon)?;
        return Ok(canon);
    }
    // For a not-yet-created direct child the parent must be appDataDir itself after canonicalize.
    let parent = dest_abs.parent().ok_or_else(|| "destBooksRoot 缺少父目录".to_string())?;
    let parent_canon = std::fs::canonicalize(parent)
        .map_err(|_| format!("destBooksRoot 必须位于 appDataDir 内（父目录不存在）：{}", dest_abs.display()))?;
    if parent_canon != app_canon {
        return Err(format!("destBooksRoot 必须位于 appDataDir 内：{}", dest_abs.display()));
    }
    check_name(&dest_abs)?;
    std::fs::create_dir_all(&dest_abs).map_err(|e| format!("创建 destBooksRoot 失败：{e}"))?;
    let canon = std::fs::canonicalize(&dest_abs).map_err(|e| format!("无法解析 destBooksRoot：{e}"))?;
    check_allowed(&canon)?;
    Ok(canon)
}

pub(crate) fn install_epub_impl(
    src: &str,
    dest_books_root: &str,
    app_data_dir: &str,
) -> Result<EpubIdentityDto, String> {
    let root = validate_install_dest_books_root(app_data_dir, dest_books_root)?;
    let files_dir = root.join("files");
    std::fs::create_dir_all(&files_dir).map_err(|e| format!("创建 files 目录失败：{e}"))?;
    let temp_path = files_dir.join(format!(".tmp.{}", temp_suffix()));
    let result = (|| -> Result<EpubIdentityDto, String> {
        let (file_hash, size) = copy_with_hash(Path::new(src), &temp_path)?;
        validate_file_hash(&file_hash)?;
        let file = File::open(&temp_path).map_err(|e| format!("打开临时 EPUB 失败：{e}"))?;
        let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("EPUB ZIP 解析失败：{e}"))?;
        let source_name = Path::new(src).file_name().map(|s| s.to_string_lossy().into_owned());
        let identity = compute_epub_identity_from_archive(&mut archive, &file_hash, size, source_name)?;
        drop(archive);
        let target = files_dir.join(format!("{file_hash}.epub"));
        let need_replace = if target.exists() {
            match sha256_file_streaming(&target.to_string_lossy()) {
                Ok((existing_hash, existing_size)) if existing_hash == file_hash && existing_size == size => false,
                _ => true,
            }
        } else {
            true
        };
        if need_replace {
            if target.exists() {
                std::fs::remove_file(&target).map_err(|e| format!("替换旧 edition 失败：{e}"))?;
            }
            std::fs::rename(&temp_path, &target).map_err(|e| format!("安装 edition 失败：{e}"))?;
        } else {
            let _ = std::fs::remove_file(&temp_path);
        }
        Ok(identity)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp_path);
    }
    result
}

pub(crate) fn verify_edition_impl(path: &str, expected_hash: &str) -> Result<VerifyEditionDto, String> {
    validate_file_hash(expected_hash)?;
    let (sha256, size) = sha256_file_streaming(path)?;
    Ok(VerifyEditionDto {
        ok: sha256 == expected_hash,
        size,
        sha256,
    })
}

/* ================= Tauri commands ================= */

#[tauri::command]
pub(crate) async fn sync_hash_file(path: String) -> Result<FileDigestDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (sha256, size) = sha256_file_streaming(&path)?;
        Ok(FileDigestDto { sha256, size })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn sync_inspect_epub(path: String) -> Result<EpubIdentityDto, String> {
    tauri::async_runtime::spawn_blocking(move || inspect_epub_impl(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn sync_install_epub(
    app: tauri::AppHandle,
    src: String,
    dest_books_root: String,
) -> Result<EpubIdentityDto, String> {
    let app_data_dir = app.path().app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录：{e}"))?
        .to_string_lossy()
        .into_owned();
    tauri::async_runtime::spawn_blocking(move || install_epub_impl(&src, &dest_books_root, &app_data_dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn sync_verify_edition(path: String, expected_hash: String) -> Result<VerifyEditionDto, String> {
    tauri::async_runtime::spawn_blocking(move || verify_edition_impl(&path, &expected_hash))
        .await
        .map_err(|e| e.to_string())?
}

/* ================= tests ================= */

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn golden() -> serde_json::Value {
        let raw = include_str!("../../../tests/fixtures/sync-golden.json");
        serde_json::from_str(raw).expect("sync-golden.json 可解析")
    }

    #[test]
    fn sha256_known_vectors_and_streaming_large_file() {
        assert_eq!(sha256_hex_str(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(sha256_hex_str("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let long = "a".repeat(3 * 1024 * 1024 + 17);
        let expected = sha256_hex_str(&long);
        let path = std::env::temp_dir().join(format!("tv-sync-hash-{}.bin", temp_suffix()));
        std::fs::write(&path, long.as_bytes()).unwrap();
        let (hash, size) = sha256_file_streaming(path.to_string_lossy().as_ref()).unwrap();
        assert_eq!(hash, expected);
        assert_eq!(size, long.len() as u64);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn golden_normalization_and_hash_vectors_match_ts() {
        let value = golden();
        for case in value["normalize"].as_array().unwrap() {
            let input = case["input"].as_str().unwrap();
            assert_eq!(normalize_for_match(input), case["match"].as_str().unwrap(), "match {input:?}");
            assert_eq!(normalize_for_chapter_hash(input), case["chapter"].as_str().unwrap(), "chapter {input:?}");
        }
        for case in value["sha256"].as_array().unwrap() {
            let input = case["input"].as_str().unwrap();
            assert_eq!(sha256_hex_str(input), case["hash"].as_str().unwrap(), "sha {input:?}");
        }
        for case in value["chapterHash"].as_array().unwrap() {
            let input = case["input"].as_str().unwrap();
            let (hash, count) = chapter_text_hash(input);
            assert_eq!(hash, case["hash"].as_str().unwrap());
            assert_eq!(count as u64, case["count"].as_u64().unwrap());
        }
    }

    #[test]
    fn inspect_sherlock_epub_is_deterministic_and_matches_fixture_expectations() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/sherlock.epub");
        let path_str = path.to_string_lossy().to_string();
        let identity = inspect_epub_impl(&path_str).expect("sherlock.epub identity");
        assert_eq!(identity.file_hash, golden()["sherlock"]["fileHash"].as_str().unwrap());
        assert_eq!(identity.book_id, golden()["sherlock"]["bookId"].as_str().unwrap());
        assert_eq!(identity.content.chapter_set_digest, golden()["sherlock"]["chapterSetDigest"].as_str().unwrap());
        assert_eq!(identity.content.text_digest, golden()["sherlock"]["textDigest"].as_str().unwrap());
        assert_eq!(identity.content.chapters.len() as u64, golden()["sherlock"]["spineCount"].as_u64().unwrap());
        assert_eq!(identity.content.strong, true);
        let again = inspect_epub_impl(&path_str).unwrap();
        assert_eq!(identity, again);
        assert!(identity.hints.title.as_deref().map(|t| !t.is_empty()).unwrap_or(false));
    }

    #[test]
    fn corrupt_zip_and_missing_opf_are_errors_not_file_fallback() {
        let dir = std::env::temp_dir().join(format!("tv-sync-corrupt-{}", temp_suffix()));
        std::fs::create_dir_all(&dir).unwrap();
        let corrupt = dir.join("bad.epub");
        std::fs::write(&corrupt, b"not a zip file").unwrap();
        assert!(inspect_epub_impl(corrupt.to_string_lossy().as_ref()).is_err());

        let no_opf = dir.join("no-opf.epub");
        let cursor = Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        writer.start_file("mimetype", options).unwrap();
        writer.write_all(b"application/epub+zip").unwrap();
        writer.start_file("META-INF/container.xml", options).unwrap();
        writer.write_all(br#"<?xml version="1.0"?><container><rootfiles><rootfile full-path="missing.opf"/></rootfiles></container>"#).unwrap();
        let cursor = writer.finish().unwrap();
        std::fs::write(&no_opf, cursor.into_inner()).unwrap();
        let err = inspect_epub_impl(no_opf.to_string_lossy().as_ref()).unwrap_err();
        assert!(err.contains("OPF") || err.contains("缺少"), "unexpected error: {err}");
        let _ = std::fs::remove_dir_all(dir);
    }

    fn write_epub(path: &Path, title: &str, author: &str, isbn: &str, chapters: Vec<(&str, &str)>, compress: bool) {
        let cursor = Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let method = if compress { zip::CompressionMethod::Deflated } else { zip::CompressionMethod::Stored };
        let options = zip::write::SimpleFileOptions::default().compression_method(method);
        writer.start_file("mimetype", zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored)).unwrap();
        writer.write_all(b"application/epub+zip").unwrap();
        writer.start_file("META-INF/container.xml", options).unwrap();
        writer.write_all(br#"<?xml version="1.0" encoding="UTF-8"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#).unwrap();
        let mut manifest = String::new();
        let mut spine = String::new();
        for (i, (name, _)) in chapters.iter().enumerate() {
            let id = format!("ch{i}");
            manifest.push_str(&format!(r#"<item id="{id}" href="text/{name}" media-type="application/xhtml+xml"/>"#));
            spine.push_str(&format!(r#"<itemref idref="{id}"/>"#));
        }
        let opf = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>{title}</dc:title><dc:creator>{author}</dc:creator><dc:language>zh</dc:language><dc:identifier>urn:isbn:{isbn}</dc:identifier></metadata><manifest>{manifest}</manifest><spine>{spine}</spine></package>"#
        );
        writer.start_file("OEBPS/content.opf", options).unwrap();
        writer.write_all(opf.as_bytes()).unwrap();
        for (name, body) in chapters {
            let xhtml = format!(r#"<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>{name}</title><style>.x{{color:red}}</style></head><body>{body}</body></html>"#);
            writer.start_file(format!("OEBPS/text/{name}"), options).unwrap();
            writer.write_all(xhtml.as_bytes()).unwrap();
        }
        let cursor = writer.finish().unwrap();
        std::fs::write(path, cursor.into_inner()).unwrap();
    }

    #[test]
    fn equivalent_content_with_different_markup_compression_has_same_digest_and_book_id() {
        let dir = std::env::temp_dir().join(format!("tv-sync-epub-{}", temp_suffix()));
        std::fs::create_dir_all(&dir).unwrap();
        let body_a = r#"<h1>Chapter One</h1><p>Hello&nbsp;<b>world</b> — this is a deterministic chapter text with <span>markup</span> and more words to exceed the minimum character threshold for identity.</p><script>ignored()</script><p hidden="hidden">hidden text should not count</p><p>第二段：全角文字ＡＢＣ与兼容字符。</p>"#;
        let body_b = r#"<h1>Chapter One</h1><p>Hello world — this is a deterministic chapter text with markup and more words to exceed the minimum character threshold for identity.</p><p style="display: none">hidden text should not count</p><p>第二段：全角文字ABC与兼容字符。</p>"#;
        let long_body_c = r#"<div><p>Another chapter body with enough characters for the chapter threshold, containing repeated words to make it long enough for testing.</p></div>"#;
        let a = dir.join("a.epub");
        let b = dir.join("b.epub");
        let c = dir.join("c.epub");
        write_epub(&a, "Book A", "Author", "9780306406157", vec![("ch1.xhtml", body_a), ("ch2.xhtml", long_body_c)], false);
        write_epub(&b, "Book B", "Other", "9780306406157", vec![("ch1.xhtml", body_b), ("ch2.xhtml", long_body_c)], true);
        write_epub(&c, "Book A", "Author", "9780306406157", vec![("ch1.xhtml", "short"), ("ch2.xhtml", long_body_c)], false);
        let ia = inspect_epub_impl(a.to_string_lossy().as_ref()).unwrap();
        let ib = inspect_epub_impl(b.to_string_lossy().as_ref()).unwrap();
        let ic = inspect_epub_impl(c.to_string_lossy().as_ref()).unwrap();
        assert_eq!(ia.content.chapter_set_digest, ib.content.chapter_set_digest);
        assert_eq!(ia.book_id, ib.book_id);
        assert_ne!(ia.file_hash, ib.file_hash);
        assert_ne!(ia.book_id, ic.book_id);
        assert_eq!(ia.hints.title.as_deref(), Some("Book A"));
        assert_eq!(ia.hints.author.as_deref(), Some("Author"));
        assert_eq!(ia.hints.isbn13.as_deref(), Some("9780306406157"));
        assert_eq!(ia.content.chapters.len(), 2);
        assert!(ia.content.chapters[0].char_count > 100);
        assert!(ia.content.chapters[1].char_count > 100);
        assert_eq!(ia.content.chapters[1].char_count, ib.content.chapters[1].char_count);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn install_verify_and_hash_file_work_and_reuse_existing_edition() {
        let dir = std::env::temp_dir().join(format!("tv-sync-install-{}", temp_suffix()));
        let dest_root = dir.join("books");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("sample.epub");
        let body = r#"<p>Install test chapter text with enough characters to exceed the required threshold for strong content identity here.</p>"#;
        write_epub(&src, "Install", "Author", "0306406152", vec![("c1.xhtml", body)], true);
        let identity = install_epub_impl(
            src.to_string_lossy().as_ref(),
            dest_root.to_string_lossy().as_ref(),
            dir.to_string_lossy().as_ref(),
        ).unwrap();
        assert_eq!(identity.hints.isbn10.as_deref(), Some("0306406152"));
        assert_eq!(identity.hints.isbn13.as_deref(), Some("9780306406157"));
        let target = dest_root.join("files").join(format!("{}.epub", identity.file_hash));
        assert!(target.exists());
        assert!(!std::fs::read_dir(dest_root.join("files")).unwrap().any(|e| {
            e.unwrap().file_name().to_string_lossy().starts_with(".tmp.")
        }));
        let verify = verify_edition_impl(target.to_string_lossy().as_ref(), &identity.file_hash).unwrap();
        assert!(verify.ok);
        assert_eq!(verify.size, identity.size);
        // second install reuses existing edition and returns identical identity
        let again = install_epub_impl(
            src.to_string_lossy().as_ref(),
            dest_root.to_string_lossy().as_ref(),
            dir.to_string_lossy().as_ref(),
        ).unwrap();
        assert_eq!(identity, again);
        // tampered file fails verify
        let mut bytes = std::fs::read(&target).unwrap();
        bytes.push(0);
        std::fs::write(&target, bytes).unwrap();
        let bad = verify_edition_impl(target.to_string_lossy().as_ref(), &identity.file_hash).unwrap();
        assert!(!bad.ok);
        // hash_file matches streaming identity
        let (hash, size) = sha256_file_streaming(src.to_string_lossy().as_ref()).unwrap();
        assert_eq!(hash, identity.file_hash);
        assert_eq!(size, identity.size);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn install_rejects_dest_outside_app_data_or_unexpected_name() {
        let dir = std::env::temp_dir().join(format!("tv-sync-dest-{}", temp_suffix()));
        let app = dir.join("appdata");
        std::fs::create_dir_all(&app).unwrap();
        let src = dir.join("sample.epub");
        let body = r#"<p>Destination validation chapter text with enough characters to exceed the required threshold for strong content identity here.</p>"#;
        write_epub(&src, "Dest", "Author", "0306406152", vec![("c1.xhtml", body)], true);
        let src_s = src.to_string_lossy().into_owned();
        let app_s = app.to_string_lossy().into_owned();
        // Allowed direct children: books and books.stage.<id>
        assert!(install_epub_impl(&src_s, &app.join("books").to_string_lossy(), &app_s).is_ok());
        assert!(install_epub_impl(&src_s, &app.join("books.stage.v1-20261105T000000Z-1").to_string_lossy(), &app_s).is_ok());

        let outside_root = dir.join("outside");
        let outside_dest = outside_root.join("books");
        let err = install_epub_impl(&src_s, &outside_dest.to_string_lossy(), &app_s).unwrap_err();
        assert!(err.contains("appDataDir") || err.contains("只允许"), "unexpected error: {err}");
        assert!(!outside_dest.exists() && !outside_root.exists(), "rejected dest must not create directories");

        let traversal = app.join("..").join("escaped-books");
        let err = install_epub_impl(&src_s, &traversal.to_string_lossy(), &app_s).unwrap_err();
        assert!(err.contains(".."), "unexpected error: {err}");
        assert!(!dir.join("escaped-books").exists());

        for bad in [app.join("dictionaries"), app.join("books/evil"), app.join("books.stage."), app.join("books.stage../x")] {
            let err = install_epub_impl(&src_s, &bad.to_string_lossy(), &app_s).unwrap_err();
            assert!(err.contains("只允许") || err.contains("appDataDir") || err.contains(".."), "unexpected error for {}: {err}", bad.display());
            assert!(!bad.exists(), "rejected dest {} must not be created", bad.display());
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let target = dir.join("symlink-target");
            std::fs::create_dir_all(&target).unwrap();
            let link = app.join("books.stage.symlink");
            symlink(&target, &link).unwrap();
            let err = install_epub_impl(&src_s, &link.to_string_lossy(), &app_s).unwrap_err();
            assert!(err.contains("appDataDir") || err.contains("只允许"), "unexpected error: {err}");
            assert!(!target.join("files").exists(), "symlink escape must not write files outside appDataDir");
            // symlink named books pointing outside must also be rejected
            let books_outside = dir.join("books-outside");
            std::fs::create_dir_all(&books_outside).unwrap();
            let books_link = dir.join("appdata2");
            std::fs::create_dir_all(&books_link).unwrap();
            symlink(&books_outside, books_link.join("books")).unwrap();
            let err = install_epub_impl(&src_s, &books_link.join("books").to_string_lossy(), &books_link.to_string_lossy()).unwrap_err();
            assert!(err.contains("appDataDir") || err.contains("只允许"), "unexpected error: {err}");
            assert!(!books_outside.join("files").exists(), "symlinked books dir must not escape appDataDir");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn id_validation_rejects_traversal_and_invalid_values() {
        assert!(validate_book_id_strict("bk_0123456789abcdef0123456789abcdef").is_ok());
        assert!(validate_book_id_strict("../etc/passwd").is_err());
        assert!(validate_book_id_strict("bk_local_0123456789abcdef01234567").is_err());
        assert!(validate_file_hash(&"a".repeat(64)).is_ok());
        assert!(validate_file_hash(&"A".repeat(64)).is_err());
        assert!(validate_file_hash("../").is_err());
        assert!(validate_device_id("dev_00000000-0000-4000-8000-00000000000a").is_ok());
        assert!(validate_device_id("dev_../../x").is_err());
    }
}
