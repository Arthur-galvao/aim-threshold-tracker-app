#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() >= 3 && args[1] == "--analyze-replay" {
        // Child mode: one JSON line on stdout, before any Tauri code runs.
        println!(
            "{}",
            aim_threshold_tracker_lib::match_replay::analyze_replay_line(std::path::Path::new(
                &args[2]
            ))
        );
        return;
    }
    aim_threshold_tracker_lib::run()
}
