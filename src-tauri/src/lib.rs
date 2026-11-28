mod commands;
mod events;
mod session;
mod state;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            use tauri::Manager;
            app.manage(state::AppState::new());
            // Probe git off the setup path so the window appears immediately.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let sink = state::command_sink(handle.clone());
                handle.state::<state::AppState>().probe_git(sink).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app::app_info,
            commands::app::reprobe_git,
            commands::repo::open_repository,
            commands::repo::close_repository,
            commands::repo::get_refs,
            commands::repo::get_graph_page,
            commands::repo::get_commit_detail,
            commands::repo::get_file_diff,
            commands::repo::find_commit_row,
            commands::repo::refresh_repository,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
