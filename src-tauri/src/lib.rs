use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent};

/// The backend process started by this window. It is stopped when the window closes.
struct BackendState {
    port: u16,
    child: Mutex<Option<Child>>,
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

/// True when the backend answers `GET /api/health` with `{"ok":true}`.
fn health_ok(port: u16) -> bool {
    match http_request(port, "GET", "/api/health") {
        Some(response) => response.contains("\"ok\":true"),
        None => false,
    }
}

/// Waits until the backend is ready, or until the timeout ends.
fn wait_for_health(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if health_ok(port) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// Folder that holds the bundled backend: node.exe, dist-server, web/dist and node_modules.
fn server_dir(app: &tauri::AppHandle) -> PathBuf {
    match app.path().resource_dir() {
        Ok(dir) => dir.join("server"),
        Err(_) => PathBuf::from("server"),
    }
}

fn spawn_backend(app: &tauri::AppHandle, port: u16) -> std::io::Result<Child> {
    let dir = server_dir(app);
    let node = dir.join("node.exe");
    let entry = dir.join("dist-server").join("server").join("index.js");
    let mut command = Command::new(node);
    command
        .arg(entry)
        .current_dir(&dir)
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("ANVIL_SHELL", "1")
        .stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.spawn()
}

/// Stops the backend politely: asks it to shut down through its own route, waits a
/// moment for it to exit, and only then kills the process.
fn stop_backend(state: &BackendState) {
    let _ = http_request(state.port, "POST", "/api/shutdown");
    let mut guard = match state.child.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some(mut child) = guard.take() {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return;
                }
            }
        }
    }
}

fn show_main_window(app: &tauri::AppHandle, port: u16) {
    if let Some(window) = app.get_webview_window("main") {
        let url = format!("http://127.0.0.1:{port}/");
        if let Ok(parsed) = url.parse::<tauri::Url>() {
            let _ = window.navigate(parsed);
        }
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let port = unused_port();
            let handle = app.handle().clone();
            match spawn_backend(&handle, port) {
                Ok(child) => {
                    app.manage(BackendState {
                        port,
                        child: Mutex::new(Some(child)),
                    });
                    std::thread::spawn(move || {
                        if !wait_for_health(port, Duration::from_secs(30)) {
                            eprintln!("Anvil backend did not answer on port {port}");
                        }
                        show_main_window(&handle, port);
                    });
                }
                Err(error) => {
                    eprintln!("Anvil could not start its backend: {error}");
                    show_main_window(&handle, port);
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build the Anvil window");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<BackendState>() {
                stop_backend(&state);
            }
        }
    });
}
