// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // git or ssh running ggit as its askpass helper: answer the prompt and exit before
    // anything Tauri-related starts.
    if let Some(code) = ggit_lib::askpass::run_helper_if_requested() {
        std::process::exit(code);
    }
    ggit_lib::run()
}
