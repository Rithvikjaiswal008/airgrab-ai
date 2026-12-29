#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod discovery;

use discovery::{DeviceBeacon, DiscoveryState};
use tauri::{AppHandle, State};

#[tauri::command]
fn start_lan_discovery(
    app: AppHandle,
    state: State<'_, DiscoveryState>,
    info: DeviceBeacon,
) -> Result<(), String> {
    discovery::start(app, &state, info)
}

#[tauri::command]
fn get_platform_info() -> serde_json::Value {
    serde_json::json!({
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "family": std::env::consts::FAMILY,
        "version": env!("CARGO_PKG_VERSION")
    })
}

fn main() {
    tauri::Builder::default()
        .manage(DiscoveryState::default())
        .invoke_handler(tauri::generate_handler![start_lan_discovery, get_platform_info])
        .run(tauri::generate_context!())
        .expect("AirGrab AI desktop startup failed");
}
