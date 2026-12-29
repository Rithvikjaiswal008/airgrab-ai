use serde::{Deserialize, Serialize};
use std::net::{SocketAddr, UdpSocket};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const DISCOVERY_PORT: u16 = 45872;
const MAGIC_PREFIX: &str = "AIRGRAB2:";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceBeacon {
    pub id: String,
    pub name: String,
    pub os: String,
    #[serde(rename = "osKey")]
    pub os_key: Option<String>,
    pub runtime: Option<String>,
    pub workspace: Option<String>,
    pub fingerprint: Option<String>,
}

#[derive(Default)]
pub struct DiscoveryState {
    pub running: Arc<AtomicBool>,
    pub self_info: Arc<Mutex<Option<DeviceBeacon>>>,
}

/// Zero-dependency UDP broadcast LAN discovery (`_airgrab._udp` equivalent).
/// Works across Windows <-> macOS on the same Wi-Fi or hotspot with no mDNS daemon requirement.
pub fn start(app: AppHandle, state: &DiscoveryState, info: DeviceBeacon) -> Result<(), String> {
    {
        let mut guard = state.self_info.lock().map_err(|_| "lock failed")?;
        *guard = Some(info.clone());
    }

    if state.running.swap(true, Ordering::SeqCst) {
        return Ok(());
    }

    let running = state.running.clone();
    let self_info = state.self_info.clone();

    thread::spawn(move || {
        let bind_addr = format!("0.0.0.0:{}", DISCOVERY_PORT);
        let socket = match UdpSocket::bind(&bind_addr) {
            Ok(s) => s,
            Err(_) => {
                running.store(false, Ordering::SeqCst);
                return;
            }
        };
        let _ = socket.set_broadcast(true);
        let _ = socket.set_read_timeout(Some(Duration::from_millis(750)));

        let broadcast_target: SocketAddr = format!("255.255.255.255:{}", DISCOVERY_PORT)
            .parse()
            .expect("valid broadcast addr");

        let mut buf = [0u8; 4096];
        let mut tick: u32 = 0;

        while running.load(Ordering::SeqCst) {
            if tick % 4 == 0 {
                if let Ok(guard) = self_info.lock() {
                    if let Some(beacon) = guard.as_ref() {
                        if let Ok(json) = serde_json::to_string(beacon) {
                            let packet = format!("{}{}", MAGIC_PREFIX, json);
                            let _ = socket.send_to(packet.as_bytes(), broadcast_target);
                        }
                    }
                }
            }
            tick = tick.wrapping_add(1);

            if let Ok((len, _addr)) = socket.recv_from(&mut buf) {
                if let Ok(text) = std::str::from_utf8(&buf[..len]) {
                    if let Some(raw_json) = text.strip_prefix(MAGIC_PREFIX) {
                        if let Ok(peer) = serde_json::from_str::<DeviceBeacon>(raw_json) {
                            if peer.id != info.id {
                                let _ = app.emit("airgrab-lan-peer", peer);
                            }
                        }
                    }
                }
            }
        }
    });

    Ok(())
}
