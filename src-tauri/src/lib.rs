#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    println!("ggit-core {}", ggit_core::VERSION);
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
