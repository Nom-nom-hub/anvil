//! Pure startup helpers for the Anvil desktop shell: server-folder lookup,
//! URL building, log location and small string helpers.
//!
//! This module uses only the Rust standard library so the unit tests below can
//! run with plain `rustc --test src-tauri/src/shell_core.rs` and with
//! `cargo test` inside the Tauri crate.

use std::path::{Path, PathBuf};

/// Name of the Node.js runtime bundled next to the server.
pub const NODE_EXE: &str = "node.exe";
/// Entry file of the bundled Anvil server, relative to the server folder.
pub const ENTRY_FILE: &str = "dist-server/server/index.js";
/// Built web app page, relative to the server folder.
pub const WEB_INDEX: &str = "web/dist/index.html";

/// How many parent folders above the exe are searched for a server folder.
const WALK_UP_LEVELS: usize = 6;

/// Local app URL for a backend port. Always ends with a slash, so the window
/// never navigates to a bare origin that the server could redirect.
pub fn app_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/")
}

/// Health check URL for a backend port.
pub fn health_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/api/health")
}

/// Plain message shown at startup when the server runs but its template files are missing.
pub const TEMPLATE_MISSING_MESSAGE: &str =
    "Anvil could not start the project template. A file it needs is missing from the install. Reinstall Anvil.";

/// Plain message naming the template files that are still missing.
pub fn template_missing_message(missing: &[String]) -> String {
    if missing.is_empty() {
        return TEMPLATE_MISSING_MESSAGE.to_string();
    }
    let shown = if missing.len() <= 5 {
        missing.join(", ")
    } else {
        format!("{}, and {} more", missing[..5].join(", "), missing.len() - 5)
    };
    format!(
        "Anvil's project template files are missing: {shown}. Press Repair to copy them from the app, or install Anvil again."
    )
}

/// Template files that are missing or differ from the copy embedded in the app.
pub fn missing_or_different_templates(dir: &Path, templates: &[(&str, &[u8])]) -> Vec<String> {
    let root = dir.join("templates");
    templates
        .iter()
        .filter(|(relative, bytes)| {
            let target = root.join(relative);
            match std::fs::read(&target) {
                Ok(actual) => actual != *bytes,
                Err(_) => true,
            }
        })
        .map(|(relative, _)| (*relative).to_string())
        .collect()
}

/// Restores every missing or incomplete template file from the copy inside the app.
/// Returns the relative paths that could not be written and are still missing.
pub fn restore_templates(dir: &Path, templates: &[(&str, &[u8])]) -> Vec<String> {
    let root = dir.join("templates");
    let mut still_missing = Vec::new();
    for (relative, bytes) in templates {
        let target = root.join(relative);
        if let Ok(actual) = std::fs::read(&target) {
            if actual == *bytes {
                continue;
            }
        }
        if let Some(parent) = target.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if std::fs::write(&target, bytes).is_err() {
            still_missing.push((*relative).to_string());
            continue;
        }
        match std::fs::read(&target) {
            Ok(actual) if actual == *bytes => {}
            _ => still_missing.push((*relative).to_string()),
        }
    }
    still_missing
}

/// Reads the relative file names from the health JSON `templates.missing` array.
pub fn missing_templates_from_health(response: &str) -> Vec<String> {
    let Some(start) = response.find("\"missing\":[") else {
        return Vec::new();
    };
    let rest = &response[start + "\"missing\":[".len()..];
    let Some(end) = rest.find(']') else {
        return Vec::new();
    };
    let body = &rest[..end];
    let mut out = Vec::new();
    let mut chars = body.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '"' {
            continue;
        }
        let mut value = String::new();
        let mut escaped = false;
        for inner in chars.by_ref() {
            if escaped {
                value.push(inner);
                escaped = false;
            } else if inner == '\\' {
                escaped = true;
            } else if inner == '"' {
                break;
            } else {
                value.push(inner);
            }
        }
        if !value.is_empty() {
            out.push(value);
        }
    }
    out
}

/// Result of reading `/api/health`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HealthState {
    /// Server is up and its project template files resolve.
    Ready,
    /// Server is up but reports missing template files.
    TemplatesMissing,
    /// Server is not up yet, or gave an unexpected answer.
    NotReady,
}

/// Reads the health JSON text. The server sends
/// `{"ok":true,"templates":{"ok":true,"path":"...","files":19,"missing":[]}}`.
pub fn classify_health(response: &str) -> HealthState {
    if !response.contains("\"ok\":true") {
        return HealthState::NotReady;
    }
    if response.contains("\"templates\":{\"ok\":true") {
        return HealthState::Ready;
    }
    if response.contains("\"templates\":{\"ok\":false") {
        return HealthState::TemplatesMissing;
    }
    HealthState::NotReady
}

/// Server folder candidates in the order they are tried:
/// 1. `<resource_dir>/server` (installed app; Tauri's resource folder)
/// 2. `<exe_dir>/server` (portable folder, installer folder)
/// 3. `<exe_dir>/portable/server` (portable folder unpacked one level deeper)
/// 4. `<parent>/server` walking up from the exe folder, up to 6 levels
///    (covers `target/release/Anvil.exe` next to `target/release/server` and
///    unpacked zip folders).
pub fn server_dir_candidates(resource_dir: Option<&Path>, exe_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut push = |candidate: PathBuf| {
        if !candidate.as_os_str().is_empty() && !out.contains(&candidate) {
            out.push(candidate);
        }
    };
    if let Some(resource) = resource_dir {
        push(resource.join("server"));
    }
    if let Some(exe) = exe_dir {
        push(exe.join("server"));
        push(exe.join("portable").join("server"));
        let mut current = exe.parent();
        for _ in 0..WALK_UP_LEVELS {
            match current {
                Some(dir) => {
                    push(dir.join("server"));
                    current = dir.parent();
                }
                None => break,
            }
        }
    }
    out
}

/// Required files that are missing from a server folder, as relative paths.
/// An empty list means the folder is complete.
pub fn missing_server_files(dir: &Path) -> Vec<String> {
    [NODE_EXE, ENTRY_FILE, WEB_INDEX]
        .iter()
        .filter(|relative| !dir.join(relative).is_file())
        .map(|relative| relative.to_string())
        .collect()
}

/// Why no usable server folder was found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LookupError {
    /// No candidate folder exists at all.
    NotFound,
    /// The first existing candidate is incomplete; `missing` lists relative paths.
    MissingFiles { dir: PathBuf, missing: Vec<String> },
}

impl LookupError {
    /// One plain sentence for the startup error screen.
    pub fn plain_message(&self) -> String {
        match self {
            LookupError::NotFound => {
                "Anvil could not find its server folder next to the app. Try installing Anvil again."
                    .to_string()
            }
            LookupError::MissingFiles { missing, .. } => {
                let names: Vec<String> = missing.iter().map(|item| plain_file_name(item)).collect();
                let verb = if names.len() == 1 { "is" } else { "are" };
                format!(
                    "Anvil's server folder is incomplete: {} {} missing. Try installing Anvil again.",
                    names.join(" and "),
                    verb
                )
            }
        }
    }
}

fn plain_file_name(relative: &str) -> String {
    match relative {
        NODE_EXE => "node.exe".to_string(),
        ENTRY_FILE => "the server program file".to_string(),
        WEB_INDEX => "the app page file".to_string(),
        other => other.to_string(),
    }
}

/// Finds the first server folder candidate that exists and holds node.exe, the
/// server entry file and the web app page. When no candidate is complete, the
/// first existing candidate is reported as incomplete.
pub fn find_server_dir(resource_dir: Option<&Path>, exe_dir: Option<&Path>) -> Result<PathBuf, LookupError> {
    let mut first_incomplete: Option<(PathBuf, Vec<String>)> = None;
    for dir in server_dir_candidates(resource_dir, exe_dir) {
        if !dir.is_dir() {
            continue;
        }
        let missing = missing_server_files(&dir);
        if missing.is_empty() {
            return Ok(dir);
        }
        if first_incomplete.is_none() {
            first_incomplete = Some((dir, missing));
        }
    }
    match first_incomplete {
        Some((dir, missing)) => Err(LookupError::MissingFiles { dir, missing }),
        None => Err(LookupError::NotFound),
    }
}

/// Folder for the backend log: `<base>/Anvil/logs`, where base is
/// `%USERPROFILE%` on Windows and `$HOME` elsewhere.
pub fn log_dir(userprofile: Option<&str>, home: Option<&str>) -> PathBuf {
    let base = userprofile
        .filter(|value| !value.trim().is_empty())
        .or(home.filter(|value| !value.trim().is_empty()))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("Anvil").join("logs")
}

/// Full path of the backend log file.
pub fn backend_log_path(userprofile: Option<&str>, home: Option<&str>) -> PathBuf {
    log_dir(userprofile, home).join("backend.log")
}

/// Escapes text as a JavaScript string literal, safe to pass to `window.eval`.
pub fn js_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '<' => out.push_str("\\u003c"),
            '>' => out.push_str("\\u003e"),
            '&' => out.push_str("\\u0026"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            other if (other as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", other as u32));
            }
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

/// JavaScript call that updates the status text on the startup screen.
pub fn status_script(status: &str, detail: Option<&str>) -> String {
    match detail {
        Some(detail) => format!(
            "window.__anvilStatus && window.__anvilStatus({}, {})",
            js_string(status),
            js_string(detail)
        ),
        None => format!("window.__anvilStatus && window.__anvilStatus({})", js_string(status)),
    }
}

/// JavaScript call that switches the startup screen to its error view.
pub fn error_script(message: &str, log_path: &str) -> String {
    format!(
        "window.__anvilError && window.__anvilError({}, {})",
        js_string(message),
        js_string(log_path)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    /// Small self-cleaning temp folder helper (the crate has no tempfile dependency).
    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> TempDir {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let path = std::env::temp_dir().join(format!(
                "anvil-shell-test-{}-{}-{}",
                std::process::id(),
                label,
                n
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            TempDir { path }
        }

        fn dir(&self, relative: &str) -> PathBuf {
            let dir = self.path.join(relative);
            fs::create_dir_all(&dir).expect("create dir");
            dir
        }

    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn make_complete_server(root: &Path) {
        fs::create_dir_all(root.join("server")).unwrap();
        for relative in [NODE_EXE, ENTRY_FILE, WEB_INDEX] {
            let file = root.join("server").join(relative);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, b"x").unwrap();
        }
    }

    #[test]
    fn app_url_and_health_url_use_the_port() {
        assert_eq!(app_url(3000), "http://127.0.0.1:3000/");
        assert_eq!(app_url(65535), "http://127.0.0.1:65535/");
        assert_eq!(health_url(51234), "http://127.0.0.1:51234/api/health");
        // The app URL must be the loopback address on the chosen port, with a trailing slash.
        let url = app_url(43123);
        assert!(url.starts_with("http://127.0.0.1:43123/"));
        assert!(url.ends_with('/'));
        assert_eq!(url.matches('/').count(), 3);
    }

    #[test]
    fn classify_health_reads_ok_and_templates() {
        let ready = "HTTP/1.1 200 OK\r\n\r\n{\"ok\":true,\"templates\":{\"ok\":true,\"path\":\"C:\\\\Anvil\\\\server\\\\templates\",\"files\":19,\"missing\":[]}}";
        assert_eq!(classify_health(ready), HealthState::Ready);
        let missing = "{\"ok\":true,\"templates\":{\"ok\":false,\"path\":\"C:\\\\Anvil\\\\server\\\\templates\",\"files\":0,\"missing\":[\"example-tool.ts\"]}}";
        assert_eq!(classify_health(missing), HealthState::TemplatesMissing);
        // Old server answers without a templates field, or nothing at all yet.
        assert_eq!(classify_health("{\"ok\":true}"), HealthState::NotReady);
        assert_eq!(classify_health(""), HealthState::NotReady);
        assert_eq!(classify_health("{\"ok\":false}"), HealthState::NotReady);
        assert!(TEMPLATE_MISSING_MESSAGE.contains("Reinstall Anvil"));
    }

    #[test]
    fn candidates_are_ordered_and_deduplicated() {
        let resource = Path::new("/opt/anvil/resources");
        let exe = Path::new("/opt/anvil/server/bin");
        let candidates = server_dir_candidates(Some(resource), Some(exe));
        // Compare with PathBuf joins so the test works with both `/` and `\` separators.
        assert_eq!(candidates[0], resource.join("server"));
        assert_eq!(candidates[1], exe.join("server"));
        assert_eq!(candidates[2], exe.join("portable").join("server"));
        assert_eq!(candidates[3], Path::new("/opt/anvil/server").join("server"));
        assert_eq!(candidates[4], Path::new("/opt/anvil").join("server"));
        assert_eq!(candidates[5], Path::new("/opt").join("server"));
        // `exe/server` must appear only once.
        let count = candidates.iter().filter(|p| **p == exe.join("server")).count();
        assert_eq!(count, 1);
    }

    #[test]
    fn candidates_work_without_a_resource_dir() {
        let exe = Path::new("/tools/Anvil/portable");
        let candidates = server_dir_candidates(None, Some(exe));
        assert_eq!(candidates[0], exe.join("server"));
        assert_eq!(candidates[1], exe.join("portable").join("server"));
        assert_eq!(candidates[2], Path::new("/tools/Anvil").join("server"));
    }

    #[test]
    fn walk_up_is_capped_at_six_levels() {
        // Path joining follows the host system, so use a nested path built with join().
        let mut exe = PathBuf::new();
        for part in ["a", "b", "c", "d", "e", "f", "g", "h"] {
            exe.push(part);
        }
        let candidates = server_dir_candidates(None, Some(&exe));
        // exe/server, exe/portable/server, then 6 parents: g, f, e, d, c, b.
        assert_eq!(candidates[0], exe.join("server"));
        assert_eq!(candidates[1], exe.join("portable").join("server"));
        assert_eq!(candidates.len(), 8);
        assert_eq!(candidates[7], Path::new("a").join("b").join("server"));
    }

    #[test]
    fn finds_server_in_resource_dir_first() {
        let tmp = TempDir::new("resource");
        let resource = tmp.dir("resources");
        let exe = tmp.dir("app");
        make_complete_server(&resource);
        make_complete_server(&exe);
        let found = find_server_dir(Some(&resource), Some(&exe)).unwrap();
        assert_eq!(found, resource.join("server"));
    }

    #[test]
    fn falls_back_to_exe_dir_server() {
        let tmp = TempDir::new("exedir");
        let resource = tmp.dir("resources"); // exists but empty
        let exe = tmp.dir("app");
        make_complete_server(&exe);
        let found = find_server_dir(Some(&resource), Some(&exe)).unwrap();
        assert_eq!(found, exe.join("server"));
    }

    #[test]
    fn falls_back_to_portable_layout() {
        // Portable zip: <root>/portable/Anvil.exe and <root>/portable/server, or
        // <root>/Anvil.exe next to <root>/portable/server.
        let tmp = TempDir::new("portable");
        let exe = tmp.dir("unzipped");
        make_complete_server(&exe.join("portable"));
        let found = find_server_dir(None, Some(&exe)).unwrap();
        assert_eq!(found, exe.join("portable").join("server"));
    }

    #[test]
    fn walks_up_from_the_exe_folder() {
        let tmp = TempDir::new("walkup");
        make_complete_server(&tmp.path);
        let exe = tmp.dir("target").join("release");
        fs::create_dir_all(&exe).unwrap();
        let found = find_server_dir(None, Some(&exe)).unwrap();
        assert_eq!(found, tmp.path.join("server"));
    }

    #[test]
    fn skips_incomplete_candidate_and_uses_a_complete_one() {
        let tmp = TempDir::new("skip");
        let resource = tmp.dir("resources");
        fs::create_dir_all(resource.join("server")).unwrap();
        fs::write(resource.join("server").join(NODE_EXE), b"x").unwrap();
        let exe = tmp.dir("app");
        make_complete_server(&exe);
        let found = find_server_dir(Some(&resource), Some(&exe)).unwrap();
        assert_eq!(found, exe.join("server"));
    }

    #[test]
    fn reports_missing_files_of_the_first_existing_folder() {
        let tmp = TempDir::new("missing");
        let resource = tmp.dir("resources");
        let server = resource.join("server");
        fs::create_dir_all(&server).unwrap();
        fs::write(server.join(NODE_EXE), b"x").unwrap();
        let error = find_server_dir(Some(&resource), None).unwrap_err();
        assert_eq!(
            error,
            LookupError::MissingFiles {
                dir: server,
                missing: vec![ENTRY_FILE.to_string(), WEB_INDEX.to_string()],
            }
        );
        let message = error.plain_message();
        assert!(message.contains("node.exe") == false, "message: {message}");
        assert!(message.contains("are missing"), "message: {message}");
    }

    #[test]
    fn reports_not_found_when_no_candidate_exists() {
        let tmp = TempDir::new("notfound");
        let empty = tmp.dir("empty");
        let error = find_server_dir(Some(&empty), Some(&empty)).unwrap_err();
        assert_eq!(error, LookupError::NotFound);
        assert!(error.plain_message().contains("could not find its server folder"));
    }

    #[test]
    fn missing_server_files_lists_all_for_an_empty_folder() {
        let tmp = TempDir::new("emptyfolder");
        let dir = tmp.dir("server");
        assert_eq!(
            missing_server_files(&dir),
            vec![NODE_EXE.to_string(), ENTRY_FILE.to_string(), WEB_INDEX.to_string()]
        );
        make_complete_server(&tmp.path);
        assert!(missing_server_files(&tmp.path.join("server")).is_empty());
    }

    #[test]
    fn log_path_uses_the_user_profile() {
        let path = backend_log_path(Some("C:\\Users\\teck"), Some("/home/teck"));
        assert_eq!(
            path,
            Path::new("C:\\Users\\teck").join("Anvil").join("logs").join("backend.log")
        );
        // No user profile: fall back to HOME.
        let path = backend_log_path(None, Some("/home/teck"));
        assert_eq!(path, Path::new("/home/teck").join("Anvil").join("logs").join("backend.log"));
        // Empty strings are ignored.
        let path = backend_log_path(Some("  "), Some("/home/teck"));
        assert_eq!(path, Path::new("/home/teck").join("Anvil").join("logs").join("backend.log"));
    }

    #[test]
    fn js_string_escapes_quotes_backslashes_and_markup() {
        assert_eq!(js_string("plain"), "\"plain\"");
        assert_eq!(
            js_string("C:\\Users\\teck\\Anvil\\logs\\backend.log"),
            "\"C:\\\\Users\\\\teck\\\\Anvil\\\\logs\\\\backend.log\""
        );
        assert_eq!(js_string("a \"b\"\nc"), "\"a \\\"b\\\"\\nc\"");
        assert_eq!(js_string("</script>"), "\"\\u003c/script\\u003e\"");
        assert_eq!(js_string("a\u{0007}b"), "\"a\\u0007b\"");
        assert_eq!(status_script("Starting", None), "window.__anvilStatus && window.__anvilStatus(\"Starting\")");
        assert_eq!(
            error_script("Bad \"thing\"", "C:\\log.txt"),
            "window.__anvilError && window.__anvilError(\"Bad \\\"thing\\\"\", \"C:\\\\log.txt\")"
        );
    }

    #[test]
    fn restores_missing_and_incomplete_templates_and_reports_unwritable_ones() {
        let tmp = TempDir::new("templates");
        let server = tmp.dir("server");
        let templates: &[(&str, &[u8])] = &[
            ("example-tool.ts", b"example template"),
            ("project/vitest.config.ts", b"vitest template"),
        ];
        assert_eq!(
            missing_or_different_templates(&server, templates),
            vec!["example-tool.ts".to_string(), "project/vitest.config.ts".to_string()]
        );

        // Partial install: one file is missing and one is empty.
        fs::create_dir_all(server.join("templates")).unwrap();
        fs::write(server.join("templates").join("example-tool.ts"), b"").unwrap();
        assert!(restore_templates(&server, templates).is_empty());
        assert_eq!(
            fs::read(server.join("templates").join("project").join("vitest.config.ts")).unwrap(),
            b"vitest template"
        );
        assert_eq!(fs::read(server.join("templates").join("example-tool.ts")).unwrap(), b"example template");
        assert!(missing_or_different_templates(&server, templates).is_empty());

        // A folder where a template file must go cannot be repaired.
        let blocked = TempDir::new("blocked");
        let blocked_server = blocked.dir("server");
        fs::create_dir_all(blocked_server.join("templates").join("project").join("vitest.config.ts")).unwrap();
        let still = restore_templates(&blocked_server, templates);
        assert_eq!(still, vec!["project/vitest.config.ts".to_string()]);
        let message = template_missing_message(&still);
        assert!(message.contains("project/vitest.config.ts"), "message: {}", message);
        assert!(message.contains("Repair"), "message: {}", message);
        assert!(!message.contains("AppData"), "message: {}", message);
    }

    #[test]
    fn reads_missing_template_names_from_health_json() {
        let response = "{\"ok\":true,\"templates\":{\"ok\":false,\"files\":18,\"missing\":[\"project/vitest.config.ts\",\"example-tool.ts\"]}}";
        assert_eq!(
            missing_templates_from_health(response),
            vec!["project/vitest.config.ts".to_string(), "example-tool.ts".to_string()]
        );
        assert!(missing_templates_from_health("{\"ok\":true,\"templates\":{\"ok\":true,\"missing\":[]}}").is_empty());
        assert!(missing_templates_from_health("no json").is_empty());
    }
}
