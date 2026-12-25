fn main() {
    // Declare the app's own commands so they are covered by the capability ACL.
    // The app page is served from http://127.0.0.1:<port>, which Tauri treats as
    // a remote origin, so its set_window_title call needs an explicit permission.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["retry_start", "quit_app", "set_window_title"]),
        ),
    )
    .expect("failed to run the Tauri build script");
}
