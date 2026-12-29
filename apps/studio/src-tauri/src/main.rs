#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::Command;

#[tauri::command]
fn check_ffmpeg_available() -> Result<String, String> {
    let out = Command::new("ffmpeg")
        .arg("-version")
        .output()
        .map_err(|e| format!("FFmpeg nicht gefunden: {e}"))?;
    if !out.status.success() {
        return Err("FFmpeg hat einen Fehler gemeldet".into());
    }
    let text = String::from_utf8_lossy(&out.stdout);
    Ok(text.lines().next().unwrap_or("ffmpeg").to_string())
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![check_ffmpeg_available])
        .run(tauri::generate_context!())
        .expect("Fehler beim Starten von SplatStage Studio");
}
