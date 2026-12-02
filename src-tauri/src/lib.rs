mod commands;
mod events;
mod ops;
mod session;
mod state;
mod watcher;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            use tauri::Manager;
            app.manage(state::AppState::new());
            let events = std::sync::Arc::new(events::TauriEvents::new(app.handle().clone()));
            app.state::<state::AppState>().sessions.attach(events, true);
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
            commands::app::command_log_backlog,
            commands::repo::open_repository,
            commands::repo::close_repository,
            commands::repo::get_refs,
            commands::repo::get_branch_divergence,
            commands::repo::get_graph_page,
            commands::repo::get_commit_detail,
            commands::repo::get_file_diff,
            commands::repo::get_stash_detail,
            commands::repo::get_stash_file_diff,
            commands::repo::find_commit_row,
            commands::repo::refresh_repository,
            commands::ops::get_status,
            commands::ops::get_worktree_diff,
            commands::ops::plan_stage,
            commands::ops::plan_unstage,
            commands::ops::plan_discard,
            commands::ops::plan_stage_hunk,
            commands::ops::plan_unstage_hunk,
            commands::ops::plan_discard_hunk,
            commands::ops::plan_commit,
            commands::ops::plan_create_branch,
            commands::ops::plan_checkout,
            commands::ops::plan_rename_branch,
            commands::ops::plan_delete_branch,
            commands::ops::plan_create_tag,
            commands::ops::plan_delete_tag,
            commands::ops::plan_stash_push,
            commands::ops::plan_stash_apply,
            commands::ops::plan_stash_pop,
            commands::ops::plan_stash_drop,
            commands::ops::plan_merge,
            commands::ops::plan_merge_abort,
            commands::ops::check_ref_name,
            commands::ops::run_plan,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
