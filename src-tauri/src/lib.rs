mod embedded_templates {
    include!(concat!(env!("OUT_DIR"), "/embedded_templates.rs"));
}
mod shell_core;

use std::fs::OpenOptions;
use std::io::{BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use shell_core::{
    app_url, backend_log_path, classify_health, error_script, find_server_dir, health_url,
    missing_or_different_templates, missing_server_files, missing_templates_from_health,
    restore_templates, server_dir_candidates, status_script, template_missing_message, HealthState,
    ENTRY_FILE, NODE_EXE, TEMPLATE_MISSING_MESSAGE, WEB_INDEX,
};
use tauri::{AppHandle, Manager, RunEvent};

/// How long the shell waits for `/api/health` before it shows the error screen.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(180);
/// First start plus up to two restarts when the backend exits during the wait.
const MAX_START_ATTEMPTS: usize = 3;
/// Pause between health checks.
const HEALTH_POLL: Duration = Duration::from_millis(250);
/// The window is never sent to the app URL before `/api/health` answers ok.

/// State shared by the startup thread, the Retry/Quit commands and the exit hook.
struct ShellState {
    log_path: PathBuf,
    port: Mutex<Option<u16>>,
    child: Mutex<Option<Child>>,
    /// True while a start/retry flow is running, so Retry cannot run twice.
    starting: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn default_log_path() -> PathBuf {
    let userprofile = std::env::var("USERPROFILE").ok();
    let home = std::env::var("HOME").ok();
    backend_log_path(userprofile.as_deref(), home.as_deref())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Appends one line to the backend log. Creates the folder when it is missing.
/// Logging never stops the app: write errors are ignored.
fn log_line(path: &Path, message: &str) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "[anvil {}] {}", now_secs(), message);
    }
}

/// Asks the operating system for a free local port.
fn unused_port() -> u16 {
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|listener| listener.local_addr())
        .map(|address| address.port())
        .unwrap_or(3000)
}

/// Sends one small HTTP request to the local backend. Returns the raw response text.
fn http_request(port: u16, method: &str, path: &str) -> Option<String> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(400)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1500)));
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).ok()?;
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    Some(response)
}

/// Reads `GET /api/health`. Returns the parsed state and the raw response text.
/// Ready means the server answers and its project template files resolve.
fn health_state(port: u16) -> (HealthState, Option<String>) {
    match http_request(port, "GET", "/api/health") {
        Some(response) => (classify_health(&response), Some(response)),
        None => (HealthState::NotReady, None),
    }
}

/// Copies a child process pipe into the backend log until the pipe closes.
fn forward_output<R: Read>(source: R, path: PathBuf) {
    let mut file = OpenOptions::new().create(true).append(true).open(&path).ok();
    let mut reader = BufReader::new(source);
    let mut buffer = [0u8; 4096];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => {
                if let Some(file) = file.as_mut() {
                    let _ = file.write_all(&buffer[..n]);
                    let _ = file.flush();
                }
            }
            Err(_) => break,
        }
    }
}

/// Starts the bundled backend with node.exe on the given port. Both output pipes
/// are copied into the log file so failures are visible after the fact.
fn spawn_backend(dir: &Path, port: u16, log_path: &Path) -> std::io::Result<Child> {
    let node = dir.join(NODE_EXE);
    let entry = dir.join(ENTRY_FILE);
    let mut command = Command::new(&node);
    command
        .arg(&entry)
        .current_dir(dir)
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("ANVIL_SHELL", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn()?;
    if let Some(stdout) = child.stdout.take() {
        let path = log_path.to_path_buf();
        std::thread::spawn(move || forward_output(stdout, path));
    }
    if let Some(stderr) = child.stderr.take() {
        let path = log_path.to_path_buf();
        std::thread::spawn(move || forward_output(stderr, path));
    }
    Ok(child)
}

/// Stops the backend politely: asks it to shut down through its own route, waits a
/// moment for it to exit, and only then kills the process.
fn stop_backend(state: &ShellState) {
    let port = lock(&state.port).take();
    if let Some(port) = port {
        log_line(&state.log_path, &format!("stopping backend on port {port}"));
        let _ = http_request(port, "POST", "/api/shutdown");
    }
    let mut guard = lock(&state.child);
    if let Some(mut child) = guard.take() {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    log_line(&state.log_path, &format!("backend stopped: {status}"));
                    return;
                }
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    log_line(&state.log_path, "backend was killed after it did not stop in time");
                    return;
                }
            }
        }
    }
}

/// Sends a status line to the startup screen. Errors are ignored: the screen
/// always shows its default "Starting Anvil…" text even if this never arrives.
fn update_status(app: &AppHandle, status: &str, detail: Option<&str>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(&status_script(status, detail));
    }
}

/// Switches the startup screen to its plain error view with Retry and Quit.
fn show_error(app: &AppHandle, message: &str, log_path: &Path) {
    log_line(log_path, &format!("showing error screen: {message}"));
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(&error_script(message, &log_path.to_string_lossy()));
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Sends the window to the local app. Only called after `/api/health` answered ok.
fn show_app(app: &AppHandle, state: &ShellState, port: u16) {
    let url_text = app_url(port);
    let Some(window) = app.get_webview_window("main") else {
        log_line(&state.log_path, "main window is missing; cannot show the app");
        return;
    };
    match url_text.parse::<tauri::Url>() {
        Ok(url) => match window.navigate(url) {
            Ok(()) => {
                log_line(&state.log_path, &format!("window navigated to {url_text}"));
                let _ = window.show();
                let _ = window.set_focus();
            }
            Err(error) => {
                log_line(&state.log_path, &format!("navigation to {url_text} failed: {error}"));
                show_error(
                    app,
                    "Anvil could not open its app page in the window. Press Retry to try again.",
                    &state.log_path,
                );
            }
        },
        Err(error) => {
            log_line(&state.log_path, &format!("app URL {url_text} is not valid: {error}"));
            show_error(
                app,
                "Anvil could not open its app page in the window. Press Retry to try again.",
                &state.log_path,
            );
        }
    }
}

/// Result of waiting for the backend to become healthy.
enum WaitResult {
    Healthy,
    /// The server answers, but its project template files are missing.
    TemplatesMissing(Vec<String>),
    /// The backend process exited during the wait.
    Exited(String),
    /// The backend did not answer before the deadline.
    Timeout,
}

/// Polls `/api/health` until the server is ready (health ok and templates found),
/// the server reports missing templates, the backend exits, or 180 s pass. Every
/// outcome is written to the log (on change, and at least every 2 s) and the
/// startup screen shows how long the wait has been running.
fn wait_for_health(app: &AppHandle, state: &ShellState, port: u16, deadline: Instant) -> WaitResult {
    let started = Instant::now();
    let mut last_log: Option<Instant> = None;
    let mut last_status: Option<Instant> = None;
    let mut last_ok = false;
    let mut checks: u64 = 0;

    loop {
        {
            let mut guard = lock(&state.child);
            match guard.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(status)) => return WaitResult::Exited(format!("{status}")),
                    Ok(None) => {}
                    Err(error) => {
                        log_line(&state.log_path, &format!("could not check the backend process: {error}"));
                    }
                },
                None => return WaitResult::Exited("process handle was already released".to_string()),
            }
        }

        checks += 1;
        let (health, raw) = health_state(port);
        let now = Instant::now();
        match health {
            HealthState::Ready => {
                log_line(
                    &state.log_path,
                    &format!(
                        "health check ok: GET {} answered {{\"ok\":true}} and its template files resolve after {:.1}s ({checks} checks)",
                        health_url(port),
                        started.elapsed().as_secs_f64()
                    ),
                );
                return WaitResult::Healthy;
            }
            HealthState::TemplatesMissing => {
                let missing_templates = raw
                    .as_deref()
                    .map(missing_templates_from_health)
                    .unwrap_or_default();
                log_line(
                    &state.log_path,
                    &format!(
                        "health check: the server answers on port {port} but its template files are missing: {} (reported: {})",
                        raw.as_deref().unwrap_or_default().replace(['\r', '\n'], " "),
                        missing_templates.join(", ")
                    ),
                );
                return WaitResult::TemplatesMissing(missing_templates);
            }
            HealthState::NotReady => {}
        }
        let ok = false;
        let should_log = match last_log {
            None => true,
            Some(at) => at.elapsed() >= Duration::from_secs(2) || ok != last_ok,
        };
        if should_log {
            last_log = Some(now);
            last_ok = ok;
            log_line(
                &state.log_path,
                &format!(
                    "health check not ready: GET {} did not answer ok yet ({}s elapsed, check {checks})",
                    health_url(port),
                    started.elapsed().as_secs()
                ),
            );
        }

        if now >= deadline {
            return WaitResult::Timeout;
        }
        if last_status.map_or(true, |at| at.elapsed() >= Duration::from_secs(1)) {
            last_status = Some(now);
            let secs = started.elapsed().as_secs();
            update_status(
                app,
                "Starting Anvil…",
                Some(&format!(
                    "Still starting the local server ({secs}s). The first run can be slow while Windows checks the files."
                )),
            );
        }
        std::thread::sleep(HEALTH_POLL);
    }
}

/// Starts the backend and waits until it is healthy. On an early exit the
/// backend is started again on a fresh port, up to 2 more times.
fn run_start_attempts(app: &AppHandle, state: &ShellState) -> Result<u16, String> {
    let log_path = &state.log_path;
    let resource_dir = app.path().resource_dir().ok();
    let exe = std::env::current_exe().ok();
    let exe_dir = exe.as_ref().and_then(|path| path.parent().map(Path::to_path_buf));

    log_line(
        log_path,
        &format!("resource dir: {}", describe_dir(resource_dir.as_deref())),
    );
    log_line(log_path, &format!("exe dir: {}", describe_dir(exe_dir.as_deref())));
    for (index, candidate) in server_dir_candidates(resource_dir.as_deref(), exe_dir.as_deref())
        .iter()
        .enumerate()
    {
        log_line(
            log_path,
            &format!(
                "server folder candidate {}: {} (exists: {})",
                index + 1,
                candidate.display(),
                candidate.is_dir()
            ),
        );
    }

    let dir = match find_server_dir(resource_dir.as_deref(), exe_dir.as_deref()) {
        Ok(dir) => dir,
        Err(error) => {
            log_line(log_path, &format!("no usable server folder: {error:?}"));
            return Err(error.plain_message());
        }
    };
    log_line(log_path, &format!("server folder: {}", dir.display()));
    log_line(
        log_path,
        &format!(
            "node.exe exists: {}; entry file exists: {}; web index exists: {}",
            dir.join(NODE_EXE).is_file(),
            dir.join(ENTRY_FILE).is_file(),
            dir.join(WEB_INDEX).is_file()
        ),
    );
    let missing = missing_server_files(&dir);
    if !missing.is_empty() {
        let message = "Anvil's server folder is incomplete. Try installing Anvil again.".to_string();
        log_line(log_path, &format!("server folder is missing: {}", missing.join(", ")));
        return Err(message);
    }

    // Startup self-check: restore missing or incomplete project templates from the
    // copy embedded in Anvil.exe before the backend starts. No raw path reaches the
    // screen: a failure names the missing template files and offers Repair.
    let template_list = embedded_templates::EMBEDDED_TEMPLATES;
    let before_repair = missing_or_different_templates(&dir, template_list);
    let still_missing = restore_templates(&dir, template_list);
    if !still_missing.is_empty() {
        let message = template_missing_message(&still_missing);
        log_line(
            log_path,
            &format!(
                "template self-check failed: could not restore {} of {} embedded template files: {}",
                still_missing.len(),
                template_list.len(),
                still_missing.join(", ")
            ),
        );
        return Err(message);
    }
    if before_repair.is_empty() {
        log_line(
            log_path,
            &format!("template self-check ok: all {} embedded template files are present", template_list.len()),
        );
    } else {
        log_line(
            log_path,
            &format!(
                "template self-check restored {} of {} template files from Anvil.exe: {}",
                before_repair.len(),
                template_list.len(),
                before_repair.join(", ")
            ),
        );
    }

    for attempt in 1..=MAX_START_ATTEMPTS {
        let port = unused_port();
        log_line(
            log_path,
            &format!("start attempt {attempt} of {MAX_START_ATTEMPTS}: chosen port {port}"),
        );
        if attempt == 1 {
            update_status(app, "Starting Anvil…", None);
        } else {
            update_status(
                app,
                "Starting Anvil again…",
                Some(&format!("Try {attempt} of {MAX_START_ATTEMPTS}.")),
            );
        }
        let child = match spawn_backend(&dir, port, log_path) {
            Ok(child) => child,
            Err(error) => {
                log_line(log_path, &format!("spawn failed: {error}"));
                return Err(format!("Anvil could not start its local server: {error}."));
            }
        };
        log_line(log_path, &format!("spawn ok: pid {}", child.id()));
        *lock(&state.port) = Some(port);
        *lock(&state.child) = Some(child);

        match wait_for_health(app, state, port, Instant::now() + STARTUP_TIMEOUT) {
            WaitResult::Healthy => return Ok(port),
            WaitResult::TemplatesMissing(missing_templates) => {
                let message = if missing_templates.is_empty() {
                    TEMPLATE_MISSING_MESSAGE.to_string()
                } else {
                    template_missing_message(&missing_templates)
                };
                log_line(
                    log_path,
                    &format!("startup failed: the server is running but its template files are missing: {message}"),
                );
                stop_backend(state);
                return Err(message);
            }
            WaitResult::Exited(how) => {
                log_line(
                    log_path,
                    &format!("backend exited before it was ready on port {port}: {how}"),
                );
                stop_backend(state);
                if attempt < MAX_START_ATTEMPTS {
                    log_line(
                        log_path,
                        &format!(
                            "starting the backend again on a new port (restart {} of {})",
                            attempt,
                            MAX_START_ATTEMPTS - 1
                        ),
                    );
                    continue;
                }
                return Err(
                    "The Anvil server stopped before it was ready. It was started three times. Press Retry to try again."
                        .to_string(),
                );
            }
            WaitResult::Timeout => {
                log_line(
                    log_path,
                    &format!(
                        "health check timed out after {}s on port {port}",
                        STARTUP_TIMEOUT.as_secs()
                    ),
                );
                stop_backend(state);
                return Err(format!(
                    "The local Anvil server did not answer within {} minutes. Press Retry to try again.",
                    STARTUP_TIMEOUT.as_secs() / 60
                ));
            }
        }
    }
    Err("The Anvil server could not be started. Press Retry to try again.".to_string())
}

fn describe_dir(dir: Option<&Path>) -> String {
    match dir {
        Some(dir) => dir.display().to_string(),
        None => "(not available)".to_string(),
    }
}

/// Runs the start flow on a background thread so the window stays responsive.
/// A second call while a flow is running is ignored.
fn start_flow(app: AppHandle) {
    let state = app.state::<ShellState>();
    if state.starting.swap(true, Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        let state = handle.state::<ShellState>();
        let result = run_start_attempts(&handle, &state);
        match result {
            Ok(port) => {
                show_app(&handle, &state, port);
                state.starting.store(false, Ordering::SeqCst);
            }
            Err(message) => {
                log_line(&state.log_path, &format!("startup failed: {message}"));
                state.starting.store(false, Ordering::SeqCst);
                show_error(&handle, &message, &state.log_path);
            }
        }
    });
}

/// Retry button on the error screen: stops any leftover backend and starts again.
#[tauri::command]
fn retry_start(app: AppHandle) {
    let state = app.state::<ShellState>();
    log_line(&state.log_path, "Retry pressed on the startup screen");
    stop_backend(&state);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval("window.__anvilReset && window.__anvilReset()");
    }
    update_status(&app, "Starting Anvil…", None);
    start_flow(app);
}

/// Repair button on the error screen: restores missing template files from the
/// copy inside Anvil.exe and starts the backend again.
#[tauri::command]
fn repair_start(app: AppHandle) {
    let state = app.state::<ShellState>();
    log_line(
        &state.log_path,
        &format!(
            "Repair pressed on the startup screen; embedded templates: {}",
            embedded_templates::EMBEDDED_TEMPLATES.len()
        ),
    );
    stop_backend(&state);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval("window.__anvilReset && window.__anvilReset()");
    }
    update_status(
        &app,
        "Repairing template files…",
        Some("Copying the project template files from the app."),
    );
    start_flow(app);
}

/// Sets the real OS window title (the web UI calls this when the open screen changes).
#[tauri::command]
fn set_window_title(app: AppHandle, title: String) {
    let title: String = title.chars().take(120).collect();
    let mut done = false;
    if let Some(window) = app.get_webview_window("main") {
        done = window.set_title(&title).is_ok();
    }
    if let Some(state) = app.try_state::<ShellState>() {
        log_line(
            &state.log_path,
            &format!("window title set: {title} (ok: {done})"),
        );
    }
}

/// Quit button on the error screen: stops the backend and closes the app.
#[tauri::command]
fn quit_app(app: AppHandle) {
    if let Some(state) = app.try_state::<ShellState>() {
        log_line(&state.log_path, "Quit pressed on the startup screen");
        stop_backend(&state);
    }
    app.exit(0);
}

pub fn run() {
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            retry_start,
            repair_start,
            quit_app,
            set_window_title
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let log_path = default_log_path();
            if let Some(parent) = log_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            app.manage(ShellState {
                log_path: log_path.clone(),
                port: Mutex::new(None),
                child: Mutex::new(None),
                starting: AtomicBool::new(false),
            });
            log_line(
                &log_path,
                &format!(
                    "Anvil {} starting on {} ({})",
                    env!("CARGO_PKG_VERSION"),
                    std::env::consts::OS,
                    std::env::consts::ARCH
                ),
            );
            log_line(&log_path, &format!("log file: {}", log_path.display()));
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
                log_line(&log_path, "startup screen shown");
            } else {
                log_line(&log_path, "main window was not created");
                return Ok(());
            }
            start_flow(handle);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build the Anvil window");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<ShellState>() {
                stop_backend(&state);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn collect_disk(dir: &Path, prefix: &str, out: &mut BTreeMap<String, Vec<u8>>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.filter_map(Result::ok) {
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            let path = entry.path();
            if path.is_dir() {
                collect_disk(&path, &rel, out);
            } else if path.is_file() {
                if let Ok(bytes) = std::fs::read(&path) {
                    out.insert(rel, bytes);
                }
            }
        }
    }

    #[test]
    fn embedded_templates_match_every_repo_template_file() {
        let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("templates");
        let mut on_disk = BTreeMap::new();
        collect_disk(&repo, "", &mut on_disk);
        let embedded: BTreeMap<String, Vec<u8>> = embedded_templates::EMBEDDED_TEMPLATES
            .iter()
            .map(|(rel, bytes)| ((*rel).to_string(), bytes.to_vec()))
            .collect();
        assert!(on_disk.len() >= 19, "repo templates look incomplete: {}", on_disk.len());
        assert_eq!(
            embedded.keys().cloned().collect::<Vec<_>>(),
            on_disk.keys().cloned().collect::<Vec<_>>(),
            "embedded template file list must equal the repo templates tree"
        );
        for (rel, bytes) in &on_disk {
            assert_eq!(embedded.get(rel), Some(bytes), "embedded bytes differ for {rel}");
        }
        assert!(embedded.contains_key("project/vitest.config.ts"));
        assert!(embedded.contains_key("example-tool.ts"));
    }
}
