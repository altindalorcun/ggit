pub mod askpass;
mod commands;
mod events;
mod netops;
mod ops;
mod session;
mod state;
mod watcher;

/// Starts the askpass bridge under the app's cache directory. Without it the app still
/// runs; network operations then get no credential prompts.
fn start_askpass(app: &tauri::App, events: std::sync::Arc<events::TauriEvents>) {
    use tauri::Manager;
    let started = app
        .path()
        .app_cache_dir()
        .map_err(std::io::Error::other)
        .and_then(|dir| {
            // The server's listener registers with the async runtime's reactor.
            tauri::async_runtime::block_on(async move { askpass::AskpassServer::new(&dir, events) })
        });
    match started {
        Ok(server) => app.state::<state::AppState>().set_askpass(server),
        Err(e) => log::warn!("ggit: credential prompts unavailable: {e}"),
    }
}

/// The diagnostics log: a rotating file in the OS log directory (plus stdout in debug
/// builds). No webview or remote target, so nothing leaves the machine.
fn log_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri_plugin_log::{RotationStrategy, Target, TargetKind};
    let mut targets = vec![Target::new(TargetKind::LogDir {
        file_name: Some(commands::diagnostics::LOG_FILE_STEM.into()),
    })];
    if cfg!(debug_assertions) {
        targets.push(Target::new(TargetKind::Stdout));
    }
    tauri_plugin_log::Builder::new()
        .clear_targets()
        .targets(targets)
        .level(log::LevelFilter::Info)
        // Chatty windowing/watcher/asset targets carry nothing a diagnosis needs below warn.
        .level_for("tao", log::LevelFilter::Warn)
        .level_for("notify", log::LevelFilter::Warn)
        .level_for("tauri", log::LevelFilter::Warn)
        .max_file_size(1_048_576)
        // One archive next to the active file (`KeepOne` would delete the log at rollover).
        .rotation_strategy(RotationStrategy::KeepSome(1))
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(log_plugin())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            use tauri::Manager;
            // Plugins initialise before this closure runs, so the logger is ready: a
            // panic any earlier has nowhere to go and the default hook reports it.
            commands::diagnostics::install_panic_hook();
            app.manage(state::AppState::new());
            let events = std::sync::Arc::new(events::TauriEvents::new(app.handle().clone()));
            app.state::<state::AppState>()
                .sessions
                .attach(events.clone(), true);
            start_askpass(app, events);
            // Probe git off the setup path so the window appears immediately.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let sink = state::command_sink(handle.clone());
                let state = handle.state::<state::AppState>();
                state.probe_git(sink).await;
                log::info!(
                    "{}",
                    commands::diagnostics::startup_line(
                        env!("CARGO_PKG_VERSION"),
                        std::env::consts::OS,
                        std::env::consts::ARCH,
                        state.git_version().as_ref().map(|v| v.raw.as_str()),
                    )
                );
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app::app_info,
            commands::app::reprobe_git,
            commands::app::command_log_backlog,
            commands::app::answer_askpass,
            commands::app::get_identity,
            commands::app::plan_set_identity,
            commands::practice::create_practice_repository,
            commands::practice::remove_practice_repository,
            commands::practice::get_practice_facts,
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
            commands::ops::plan_fetch_all,
            commands::ops::plan_pull,
            commands::ops::plan_remember_pull,
            commands::ops::plan_push,
            commands::ops::plan_add_remote,
            commands::ops::plan_remove_remote,
            commands::ops::plan_rebase_abort,
            commands::ops::get_conflict,
            commands::ops::get_operation_state,
            commands::ops::plan_take_side,
            commands::ops::plan_mark_resolved,
            commands::ops::plan_resolve_hunks,
            commands::ops::plan_resolve_text,
            commands::ops::plan_rebase_continue,
            commands::ops::get_mergetool_config,
            commands::ops::plan_mergetool,
            commands::ops::check_url,
            commands::ops::plan_clone,
            commands::ops::plan_init,
            commands::ops::run_detached_plan,
            commands::ops::cancel_plan,
            commands::files::open_in_editor,
            commands::files::reveal_in_folder,
            commands::diagnostics::reveal_log_file,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                use tauri::Manager;
                // Tauri may never drop its managed state: remove the askpass socket now.
                if let Some(askpass) = app.state::<state::AppState>().askpass() {
                    askpass.shutdown();
                }
            }
        });
}
