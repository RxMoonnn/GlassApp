//! Title and picture of a shared link, read from the page itself.
//!
//! Opening a page tells its owner this computer's address, so only well-known sites load on
//! their own; the rest wait for a click. Addresses of the local network are never contacted.
use crate::{AppState, db::now_secs};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::{
    net::IpAddr,
    sync::{Arc, LazyLock},
    time::Duration,
};
use tauri::State;
use tokio::sync::Semaphore;
use ureq::{
    Agent,
    config::Config,
    http::Uri,
    unversioned::{
        resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver},
        transport::{DefaultConnector, NextTimeout},
    },
};

const MAX_PAGE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 2 * 1024 * 1024;
const RETRY_AFTER_SECS: i64 = 6 * 3600;

const KNOWN_SITES: &[&str] = &[
    "youtube.com", "youtu.be", "ytimg.com", "instagram.com", "cdninstagram.com", "tiktok.com",
    "tiktokcdn.com", "tiktokcdn-us.com", "facebook.com", "fb.watch", "fbcdn.net", "x.com",
    "twitter.com", "twimg.com", "threads.com", "threads.net", "whatsapp.com", "whatsapp.net",
    "spotify.com", "scdn.co", "spotifycdn.com", "github.com", "githubusercontent.com",
    "githubassets.com", "wikipedia.org", "wikimedia.org", "vimeo.com", "vimeocdn.com",
    "twitch.tv", "jtvnw.net", "reddit.com", "redd.it", "redditmedia.com", "pinterest.com",
    "pinimg.com", "linkedin.com", "licdn.com", "google.com", "goo.gl", "googleusercontent.com",
    "gstatic.com", "ggpht.com", "mercadolibre.com.co", "mlstatic.com", "netflix.com", "nflxext.com",
];

const VIDEO_SITES: &[&str] = &[
    "youtube.com", "youtu.be", "tiktok.com", "fb.watch", "vimeo.com", "twitch.tv",
];

static FETCHES: Semaphore = Semaphore::const_new(4);

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct LinkPreview {
    /// `ready`, `ask` (the page is only opened after a click) or `none`.
    pub state: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub site: Option<String>,
    pub image: Option<String>,
    pub video: bool,
}

impl LinkPreview {
    fn state(state: &str) -> Self {
        Self { state: state.into(), ..Self::default() }
    }
}

fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !(ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_broadcast()
                || ip.is_documentation()
                || ip.is_multicast()
                || a == 0
                || a >= 240
                || (a == 100 && (64..128).contains(&b))
                || (a == 192 && b == 0 && c == 0)
                || (a == 198 && (b == 18 || b == 19)))
        }
        IpAddr::V6(ip) => {
            if let Some(v4) = ip.to_ipv4_mapped() {
                return is_public(IpAddr::V4(v4));
            }
            let first = ip.segments()[0];
            // Only global unicast, minus the ranges that tunnel to IPv4 or are for examples.
            (first & 0xe000) == 0x2000
                && first != 0x2002
                && !(first == 0x2001 && matches!(ip.segments()[1], 0 | 0xdb8))
        }
    }
}

#[derive(Debug, Default)]
struct PublicResolver(DefaultResolver);

impl Resolver for PublicResolver {
    fn resolve(
        &self,
        uri: &Uri,
        config: &Config,
        timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        let mut allowed = self.empty();
        for addr in self.0.resolve(uri, config, timeout)?.iter().filter(|a| is_public(a.ip())) {
            allowed.push(*addr);
        }
        if allowed.is_empty() { Err(ureq::Error::HostNotFound) } else { Ok(allowed) }
    }
}

impl std::fmt::Debug for LinkAgent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("LinkAgent")
    }
}

struct LinkAgent(Agent);

static AGENT: LazyLock<LinkAgent> = LazyLock::new(|| {
    let config = Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(12)))
        .max_redirects(0)
        .max_redirects_will_error(false)
        .http_status_as_error(false)
        .https_only(true)
        .proxy(None)
        .user_agent("Mozilla/5.0 (compatible; GlassApp; link preview)")
        .build();
    LinkAgent(Agent::with_parts(config, DefaultConnector::default(), PublicResolver::default()))
});

fn on_list(host: &str, list: &[&str]) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    list.iter().any(|site| host == *site || host.strip_suffix(site).is_some_and(|rest| rest.ends_with('.')))
}

/// An https address of a normal site, without the part after `#`.
fn clean_url(raw: &str) -> Option<url::Url> {
    let raw = raw.trim();
    let with_scheme = if raw.contains("://") { raw.to_owned() } else { format!("https://{raw}") };
    let mut url = url::Url::parse(&with_scheme).ok()?;
    if url.scheme() == "http" {
        url.set_scheme("https").ok()?;
    }
    let host_ok = matches!(url.host(), Some(url::Host::Domain(d)) if d.contains('.'));
    if url.scheme() != "https" || !host_ok || !url.username().is_empty() || url.password().is_some()
        || url.port().is_some() || raw.len() > 2000 {
        return None;
    }
    url.set_fragment(None);
    Some(url)
}

enum Fetched {
    Body(url::Url, Vec<u8>),
    /// The link leads to a site that needs a click.
    Ask,
}

fn fetch(start: &url::Url, limit: u64, any_site: bool, accept: &str) -> Result<Fetched, String> {
    let mut url = start.clone();
    for _ in 0..6 {
        if !any_site && !on_list(url.host_str().unwrap_or(""), KNOWN_SITES) {
            return Ok(Fetched::Ask);
        }
        let mut response = AGENT
            .0
            .get(url.as_str())
            .header("accept", accept)
            .header("accept-language", "es,en;q=0.7")
            .call()
            .map_err(|e| e.to_string())?;
        if response.status().is_redirection() {
            let next = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| url.join(v).ok())
                .ok_or("redirección sin destino")?;
            url = clean_url(next.as_str()).ok_or("redirección no válida")?;
            continue;
        }
        if !response.status().is_success() {
            return Err(format!("respuesta {}", response.status()));
        }
        use std::io::Read;
        let mut body = Vec::new();
        // The tags are at the top: a page longer than the limit is cut, not refused.
        response
            .body_mut()
            .as_reader()
            .take(limit)
            .read_to_end(&mut body)
            .map_err(|e| e.to_string())?;
        return Ok(Fetched::Body(url, body));
    }
    Err("demasiadas redirecciones".into())
}

fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let known = rest.find(';').filter(|end| *end <= 10).and_then(|end| {
            let name = &rest[1..end];
            let ch = match name {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "nbsp" => Some(' '),
                _ => name
                    .strip_prefix("#x")
                    .or_else(|| name.strip_prefix("#X"))
                    .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                    .or_else(|| name.strip_prefix('#').and_then(|n| n.parse().ok()))
                    .and_then(char::from_u32),
            }?;
            Some((ch, end + 1))
        });
        match known {
            Some((ch, used)) => {
                out.push(ch);
                rest = &rest[used..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Name and value pairs of one HTML tag.
fn attributes(tag: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut rest = tag;
    while let Some(eq) = rest.find('=') {
        let name = rest[..eq]
            .trim_end()
            .rsplit(|c: char| c.is_whitespace() || c == '/')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        let value = rest[eq + 1..].trim_start();
        let (text, after) = match value.chars().next() {
            Some(quote @ ('"' | '\'')) => match value[1..].find(quote) {
                Some(end) => (&value[1..=end], &value[end + 2..]),
                None => return out,
            },
            _ => value.split_at(value.find(char::is_whitespace).unwrap_or(value.len())),
        };
        out.push((name, unescape(text)));
        rest = after;
    }
    out
}

fn tidy(text: &str, max: usize) -> Option<String> {
    let text = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .filter(|c| !matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .collect::<String>();
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = text.chars().take(max).collect();
    (!short.is_empty()).then_some(short)
}

/// Reads the preview tags of a page. The picture comes back as an address, still to be loaded.
fn read_page(html: &str) -> LinkPreview {
    let mut found: Vec<(String, String)> = Vec::new();
    let mut rest = html;
    while let Some(start) = rest.find("<meta").or_else(|| rest.find("<META")) {
        rest = &rest[start + 5..];
        // A quoted value may contain '>', so the end is searched outside quotes.
        let mut quote = None;
        let end = rest.char_indices().find_map(|(i, c)| match (quote, c) {
            (None, '>') => Some(i),
            (None, '"' | '\'') => {
                quote = Some(c);
                None
            }
            (Some(q), c) if q == c => {
                quote = None;
                None
            }
            _ => None,
        });
        let Some(end) = end else { break };
        let attrs = attributes(&rest[..end]);
        let get = |name: &str| attrs.iter().find(|(n, _)| n == name).map(|(_, v)| v.clone());
        if let (Some(name), Some(content)) = (get("property").or_else(|| get("name")), get("content")) {
            if !content.trim().is_empty() {
                found.push((name.to_ascii_lowercase(), content));
            }
        }
        rest = &rest[end..];
    }
    let pick = |names: &[&str]| {
        names.iter().find_map(|name| found.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str()))
    };
    let page_title = html
        .find("<title")
        .and_then(|i| html[i..].find('>').map(|j| i + j + 1))
        .and_then(|i| html[i..].find("</title").map(|j| unescape(&html[i..i + j])));
    LinkPreview {
        state: "ready".into(),
        title: pick(&["og:title", "twitter:title"])
            .map(str::to_owned)
            .or(page_title)
            .and_then(|t| tidy(&t, 160)),
        description: pick(&["og:description", "twitter:description", "description"])
            .and_then(|t| tidy(t, 240)),
        site: pick(&["og:site_name"]).and_then(|t| tidy(t, 60)),
        image: pick(&["og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"])
            .map(|u| u.trim().to_owned()),
        video: pick(&["og:video", "og:video:url", "og:video:secure_url"]).is_some()
            || pick(&["og:type"]).is_some_and(|t| t.starts_with("video")),
    }
}

/// YouTube and TikTok publish the preview of a video as data, which is lighter than the page.
fn oembed_address(url: &url::Url) -> Option<url::Url> {
    let host = url.host_str()?;
    let base = if on_list(host, &["youtube.com", "youtu.be"]) {
        "https://www.youtube.com/oembed?format=json"
    } else if on_list(host, &["tiktok.com"]) && url.path().contains("/video/") {
        "https://www.tiktok.com/oembed"
    } else {
        return None;
    };
    let mut address = url::Url::parse(base).ok()?;
    address.query_pairs_mut().append_pair("url", url.as_str());
    Some(address)
}

fn read_oembed(body: &[u8]) -> Option<LinkPreview> {
    let data: serde_json::Value = serde_json::from_slice(body).ok()?;
    let text = |key: &str, max| data.get(key).and_then(|v| v.as_str()).and_then(|t| tidy(t, max));
    let preview = LinkPreview {
        state: "ready".into(),
        title: text("title", 160).or_else(|| text("author_name", 160)),
        description: text("author_name", 240),
        site: text("provider_name", 60),
        image: data.get("thumbnail_url").and_then(|v| v.as_str()).map(str::to_owned),
        video: true,
    };
    preview.title.is_some().then_some(preview)
}

fn is_video_path(url: &url::Url) -> bool {
    let host = url.host_str().unwrap_or("");
    let path = url.path();
    on_list(host, VIDEO_SITES)
        || (on_list(host, &["instagram.com", "facebook.com"])
            && ["/reel", "/share/r/", "/share/v/", "/videos/", "/watch", "/tv/"].iter().any(|p| path.contains(p)))
}

fn load(url: &url::Url, any_site: bool) -> Result<LinkPreview, String> {
    let page = "text/html,application/xhtml+xml";
    let mut preview = None;
    let mut target = url.clone();
    if on_list(url.host_str().unwrap_or(""), &["tiktok.com"]) && oembed_address(url).is_none() {
        // Short TikTok links only redirect: follow them to know the video.
        if let Fetched::Body(end, body) = fetch(url, MAX_PAGE_BYTES, any_site, page)? {
            preview = Some(read_page(&String::from_utf8_lossy(&body)));
            target = end;
        }
    }
    if let Some(address) = oembed_address(&target) {
        if let Ok(Fetched::Body(_, body)) = fetch(&address, MAX_PAGE_BYTES, any_site, "application/json") {
            preview = read_oembed(&body).or(preview);
        }
    }
    let mut preview = match preview {
        Some(preview) => preview,
        None => match fetch(url, MAX_PAGE_BYTES, any_site, page)? {
            Fetched::Ask => return Ok(LinkPreview::state("ask")),
            Fetched::Body(end, body) => {
                target = end;
                read_page(&String::from_utf8_lossy(&body))
            }
        },
    };
    preview.video |= is_video_path(&target);
    preview.image = preview
        .image
        .and_then(|address| target.join(&address).ok())
        .and_then(|address| clean_url(address.as_str()))
        // The picture is chosen by the page itself, so it follows the page's permission.
        .and_then(|address| match fetch(&address, MAX_IMAGE_BYTES + 1, true, "image/*") {
            Ok(Fetched::Body(_, bytes)) if bytes.len() as u64 <= MAX_IMAGE_BYTES => image_mime(&bytes).map(|mime| {
                format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
            }),
            _ => None,
        });
    if preview.title.is_none() && preview.image.is_none() {
        return Ok(LinkPreview::state("none"));
    }
    Ok(preview)
}

/// The preview of a link. `ask` is true when the person clicked to load it.
#[tauri::command]
pub async fn get_link_preview(
    state: State<'_, AppState>,
    url: String,
    ask: bool,
) -> Result<LinkPreview, String> {
    let Some(clean) = clean_url(&url) else {
        return Ok(LinkPreview::state("none"));
    };
    let key = clean.to_string();
    if let Some((saved, at)) = state.db.link_preview(&key) {
        if let Ok(preview) = serde_json::from_str::<LinkPreview>(&saved) {
            let settled = match preview.state.as_str() {
                "ready" => true,
                "ask" => !ask,
                _ => !ask && now_secs() - at < RETRY_AFTER_SECS,
            };
            if settled {
                return Ok(preview);
            }
        }
    }
    if !ask && !on_list(clean.host_str().unwrap_or(""), KNOWN_SITES) {
        return Ok(LinkPreview::state("ask"));
    }
    let _turn = FETCHES.acquire().await.map_err(|e| e.to_string())?;
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || {
        let preview = load(&clean, ask).unwrap_or_else(|e| {
            log::debug!("Link preview failed: {e}");
            LinkPreview::state("none")
        });
        if let Ok(json) = serde_json::to_string(&preview) {
            let _ = db.save_link_preview(&key, &json);
        }
        preview
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_addresses_are_never_public() {
        for ip in ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.20.0.1", "169.254.169.254", "100.64.0.1",
            "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:192.168.1.1", "64:ff9b::a00:1", "2002:a00:1::"] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["8.8.8.8", "2606:4700:4700::1111"] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn only_normal_https_sites_are_opened() {
        assert_eq!(clean_url("http://a.example/x#y").unwrap().as_str(), "https://a.example/x");
        assert_eq!(clean_url("www.a.example").unwrap().as_str(), "https://www.a.example/");
        for bad in ["https://192.168.1.1/", "https://localhost/", "ftp://a.example", "https://u:p@a.example",
            "https://a.example:8080/", "javascript:alert(1)", "https://[::1]/"] {
            assert!(clean_url(bad).is_none(), "{bad}");
        }
        assert!(on_list("www.youtube.com", KNOWN_SITES));
        assert!(!on_list("notyoutube.com", KNOWN_SITES));
        assert!(!on_list("youtube.com.evil.example", KNOWN_SITES));
    }

    #[test]
    fn reads_the_tags_in_any_order() {
        let page = r#"<title>Otro</title><meta content="A &amp; B > C" property="og:title">
            <meta name='description' content='Una&#x20;l&#237;nea'><META property=og:type content=video.other>
            <meta property="og:image" content="/foto.jpg?a=1&amp;b=2"/>"#;
        let preview = read_page(page);
        assert_eq!(preview.title.as_deref(), Some("A & B > C"));
        assert_eq!(preview.description.as_deref(), Some("Una línea"));
        assert_eq!(preview.image.as_deref(), Some("/foto.jpg?a=1&b=2"));
        assert_eq!(read_page("<title>Solo</title>").title.as_deref(), Some("Solo"));
        assert_eq!(read_page("<meta property=\"og:title").title, None);
    }

    #[test]
    fn pictures_are_checked_by_content() {
        assert_eq!(image_mime(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(image_mime(b"<svg xmlns"), None);
    }

    /// Needs the internet: `cargo test --lib live_ -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_previews() {
        for link in [
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://www.instagram.com/instagram/",
            "https://www.facebook.com/facebook",
            "https://www.tiktok.com/@tiktok",
            "https://github.com/tauri-apps/tauri",
            "https://www.wikipedia.org/",
        ] {
            let p = load(&clean_url(link).unwrap(), false).unwrap();
            println!("{link}: {} {:?} image={} video={}", p.state, p.title, p.image.map_or(0, |i| i.len()), p.video);
        }
        assert!(fetch(&url::Url::parse("https://localtest.me/").unwrap(), 10, true, "*/*").is_err());
    }
}
