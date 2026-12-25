//! Looks for a newer version among the published releases of the GitHub repository.
//!
//! It runs when the person asks for it and, unless they turn it off, twice a day. Nothing is downloaded or installed from here.
use serde::{Deserialize, Serialize};
use std::time::Duration;

const RELEASES_API: &str = "https://api.github.com/repos/RxMoonnn/GlassApp/releases?per_page=30";
const RELEASES_PAGE: &str = "https://github.com/RxMoonnn/GlassApp/releases";

#[derive(Debug, Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    draft: bool,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct UpdateCheck {
    /// `newer`, `current`, or `unavailable` when GitHub shows no release to the public.
    state: &'static str,
    latest: Option<String>,
    url: String,
}

/// Only plain versions such as `v0.4.2`, so a tag can go into the address as it is.
fn parse_version(tag: &str) -> Option<[u32; 3]> {
    let mut parts = tag.strip_prefix('v').unwrap_or(tag).split('.');
    let mut version = [0; 3];
    for slot in &mut version {
        let part = parts.next()?;
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *slot = part.parse().ok()?;
    }
    parts.next().is_none().then_some(version)
}

fn compare(current: &str, releases: &[Release]) -> UpdateCheck {
    let newest = releases
        .iter()
        .filter(|r| !r.draft)
        .filter_map(|r| Some((parse_version(&r.tag_name)?, r.tag_name.as_str())))
        .max_by_key(|(version, _)| *version);
    let Some((version, tag)) = newest else {
        return UpdateCheck { state: "unavailable", latest: None, url: RELEASES_PAGE.into() };
    };
    let newer = parse_version(current).is_some_and(|current| version > current);
    UpdateCheck {
        state: if newer { "newer" } else { "current" },
        latest: Some(tag.trim_start_matches('v').to_owned()),
        url: if newer { format!("{RELEASES_PAGE}/tag/{tag}") } else { RELEASES_PAGE.into() },
    }
}

fn check() -> Result<UpdateCheck, String> {
    let offline = |_| "No se pudo consultar GitHub. Revisa tu conexión e inténtalo de nuevo.".to_string();
    let mut response = ureq::get(RELEASES_API)
        .header("accept", "application/vnd.github+json")
        .header("user-agent", "GlassApp")
        .config()
        .timeout_global(Some(Duration::from_secs(12)))
        .http_status_as_error(false)
        .https_only(true)
        .build()
        .call()
        .map_err(offline)?;
    match response.status().as_u16() {
        200 => {}
        // GitHub answers the same for a private repository and for one that does not exist.
        404 => return Ok(compare(env!("CARGO_PKG_VERSION"), &[])),
        403 | 429 => return Err("GitHub recibió demasiadas consultas. Inténtalo más tarde.".into()),
        status => return Err(format!("GitHub respondió con el error {status}.")),
    }
    let body = response.body_mut().with_config().limit(4 * 1024 * 1024).read_to_vec().map_err(offline)?;
    let releases: Vec<Release> =
        serde_json::from_slice(&body).map_err(|_| "GitHub envió una respuesta inesperada.".to_string())?;
    Ok(compare(env!("CARGO_PKG_VERSION"), &releases))
}

#[tauri::command]
pub async fn check_for_updates() -> Result<UpdateCheck, String> {
    tauri::async_runtime::spawn_blocking(check).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, draft: bool) -> Release {
        Release { tag_name: tag.into(), draft }
    }

    #[test]
    fn picks_the_highest_published_version() {
        let found = compare("0.4.9", &[release("v0.4.10", false), release("v0.4.2", false), release("v0.5.0", true)]);
        assert_eq!(found.state, "newer");
        assert_eq!(found.latest.as_deref(), Some("0.4.10"));
        assert_eq!(found.url, "https://github.com/RxMoonnn/GlassApp/releases/tag/v0.4.10");
    }

    #[test]
    fn same_or_older_versions_are_not_offered() {
        assert_eq!(compare("0.4.2", &[release("v0.4.2", false)]).state, "current");
        assert_eq!(compare("0.5.0", &[release("v0.4.2", false)]).state, "current");
    }

    #[test]
    fn unusable_tags_and_empty_lists_are_unavailable() {
        assert_eq!(compare("0.4.2", &[]).state, "unavailable");
        assert_eq!(compare("0.4.2", &[release("v9.0.0/../x", false), release("nightly", false)]).state, "unavailable");
    }
}
