//! social-tunnel menu bar app. The CLI is the only tunnel, status and check implementation; this
//! crate runs it as a sidecar and draws its state (AGENTS.md).

pub mod after_join;
pub mod devices;
mod domain_calls;
pub mod doctor;
pub mod domains;
pub mod driver;
pub mod login;
pub mod model;
pub mod nav;
pub mod settings;
pub mod sidecar;
pub mod status;
pub mod supervisor;

use after_join::AfterJoin;
pub use after_join::CheckWhenUp;
use driver::{Driver, Icon, PollGate, Snapshot, TraySink, FRAME_MS, POLL_MS};
use domain_calls::{ConfigStamp, DomainCalls};
use doctor::{Clipboard, Doctors};
use devices::{DeviceCall, DeviceCode, DeviceError, DeviceMode, DeviceReply, DeviceRole, FleetList, FleetView, Invite};
use domains::{DomainCall, DomainError, DomainView, ErrorCode};
use model::{Doctor, Entry, Inputs, TrayImage, Tracker};
use sidecar::{CancellableRunner, SidecarCall};
use status::{read_status, StatusRead, MAX_STDOUT, STATUS_TIMEOUT_MS};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use supervisor::{ProcessSpawner, Supervisor, STOP_WAIT_MS};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;

const TRAY_ID: &str = "main";
const TICK_MS: u64 = 100;

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn image(icon: Icon) -> Image<'static> {
    match icon {
        Icon::State(TrayImage::NotSetUp | TrayImage::Idle) => tauri::include_image!("icons/tray/not-set-up@2x.png"),
        Icon::State(TrayImage::Connected) => tauri::include_image!("icons/tray/connected@2x.png"),
        Icon::State(TrayImage::Disconnected) => tauri::include_image!("icons/tray/disconnected@2x.png"),
        Icon::State(TrayImage::Blocked) => tauri::include_image!("icons/tray/blocked@2x.png"),
        Icon::State(TrayImage::Reconnecting) | Icon::Frame(0) => tauri::include_image!("icons/tray/reconnecting-0@2x.png"),
        Icon::Frame(1) => tauri::include_image!("icons/tray/reconnecting-1@2x.png"),
        Icon::Frame(2) => tauri::include_image!("icons/tray/reconnecting-2@2x.png"),
        Icon::Frame(3) => tauri::include_image!("icons/tray/reconnecting-3@2x.png"),
        Icon::Frame(4) => tauri::include_image!("icons/tray/reconnecting-4@2x.png"),
        Icon::Frame(5) => tauri::include_image!("icons/tray/reconnecting-5@2x.png"),
        Icon::Frame(6) => tauri::include_image!("icons/tray/reconnecting-6@2x.png"),
        Icon::Frame(_) => tauri::include_image!("icons/tray/reconnecting-7@2x.png"),
    }
}

#[cfg(target_os = "macos")]
fn reduce_motion() -> bool {
    objc2_app_kit::NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceMotion()
}

#[cfg(not(target_os = "macos"))]
fn reduce_motion() -> bool {
    false
}

#[cfg(target_os = "macos")]
fn reduce_transparency() -> bool {
    objc2_app_kit::NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceTransparency()
}

#[cfg(not(target_os = "macos"))]
fn reduce_transparency() -> bool {
    false
}

struct Core {
    tracker: Tracker,
    status: StatusRead,
    driver: Driver,
    sup: Supervisor,
    spawner: ProcessSpawner,
    /// The last model showed the lock-down alarm (criterion 88).
    lockdown: bool,
    open_at_login: bool,
    fleet: FleetList,
    /// The newest status read already shown; an older one that ends later is dropped.
    status_seen: u64,
}

struct AppState {
    core: Mutex<Core>,
    gate: PollGate,
    domain_calls: DomainCalls,
    doctors: Doctors,
    /// Set by Quit: cancels the app's short-lived sidecar calls (criterion 46).
    quitting: Arc<AtomicBool>,
    sidecar: PathBuf,
    fleet_gate: PollGate,
    /// A clock that never goes back, unlike the wall clock.
    fleet_polled: Mutex<Option<Instant>>,
    reads: AtomicU64,
    /// Join ends with a doctor run on the port `run` would take, so nothing starts `run` until then.
    joining: AtomicBool,
    after_join: AfterJoin,
    /// The last invite, so Copy can reach the clipboard without giving the webview clipboard access.
    invite: Mutex<Option<Invite>>,
    /// Bumped to stop the running frame timer.
    timer_generation: Arc<AtomicU64>,
}

/// Ends a busy flag even when the work panics.
struct Release<F: Fn()>(F);

impl<F: Fn()> Drop for Release<F> {
    fn drop(&mut self) {
        (self.0)();
    }
}

fn next_read(state: &AppState) -> u64 {
    state.reads.fetch_add(1, Ordering::SeqCst) + 1
}

struct TauriSink<'a> {
    app: &'a AppHandle,
}

impl TraySink for TauriSink<'_> {
    fn set_icon(&mut self, icon: Icon) {
        if let Some(tray) = self.app.tray_by_id(TRAY_ID) {
            let _ = tray.set_icon(Some(image(icon)));
            let _ = tray.set_icon_as_template(true);
        }
    }

    fn set_menu(&mut self, entries: &[Entry]) {
        if let (Some(tray), Ok(menu)) = (self.app.tray_by_id(TRAY_ID), build_menu(self.app, entries)) {
            let _ = tray.set_menu(Some(menu));
        }
    }

    fn emit_snapshot(&mut self, snapshot: &Snapshot) {
        let _ = self.app.emit("snapshot", snapshot);
    }

    fn start_timer(&mut self) {
        let state = self.app.state::<AppState>();
        let generation = state.timer_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let app = self.app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(FRAME_MS));
            let state = app.state::<AppState>();
            if state.timer_generation.load(Ordering::SeqCst) != generation {
                return;
            }
            let mut core = state.core.lock().unwrap();
            core.driver.tick(&mut TauriSink { app: &app });
        });
    }

    fn stop_timer(&mut self) {
        self.app.state::<AppState>().timer_generation.fetch_add(1, Ordering::SeqCst);
    }
}

fn build_menu(app: &AppHandle, entries: &[Entry]) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;
    for (n, entry) in entries.iter().enumerate() {
        match entry {
            Entry::Info { text } => menu.append(&MenuItem::with_id(app, format!("info-{n}"), text, false, None::<&str>)?)?,
            Entry::Action { id, text, enabled, accelerator } => {
                menu.append(&MenuItem::with_id(app, id, text, *enabled, accelerator.as_deref())?)?
            }
            Entry::Check { id, text, checked } => {
                menu.append(&CheckMenuItem::with_id(app, id, text, true, *checked, None::<&str>)?)?
            }
            Entry::Separator => menu.append(&PredefinedMenuItem::separator(app)?)?,
        }
    }
    Ok(menu)
}

/// One status poll: run the sidecar, read the result, redraw.
fn poll(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.quitting.load(Ordering::SeqCst) || state.joining.load(Ordering::SeqCst) {
        return;
    }
    let read_id = next_read(&state);
    let out = sidecar::call(
        &CancellableRunner(state.quitting.clone()),
        &state.sidecar,
        &SidecarCall::TrayStatus,
        None,
        Duration::from_millis(STATUS_TIMEOUT_MS),
        MAX_STDOUT,
    );
    let read = match out {
        Ok(out) => read_status(&out, |path| Path::new(path).try_exists().unwrap_or(false)),
        Err(_) => StatusRead::Unreadable,
    };
    let config_path = match &read {
        StatusRead::Run(run) => run.config_path.as_deref(),
        StatusRead::ConfigInvalid { config_path, .. } => Some(config_path.as_str()),
        StatusRead::Unreadable => None,
    };
    let config = config_path.and_then(|path| ConfigStamp::read(path).ok());
    let enrollment = match &read {
        StatusRead::Run(run) => run.tray_enrollment,
        _ => None,
    };
    let now = now_ms();
    let mut core = state.core.lock().unwrap();
    if state.quitting.load(Ordering::SeqCst) {
        return;
    }
    if read_id < core.status_seen {
        return;
    }
    core.status_seen = read_id;
    state.domain_calls.observe(config, enrollment);
    core.tracker.observe(&read, now);
    // The spawn decision comes before the tray is judged (criterion 50).
    let Core { sup, spawner, .. } = &mut *core;
    sup.on_status(&read, now, spawner);
    core.status = read;
    core.fleet.enrolled_in(state.domain_calls.scope());
    let image = redraw(app, &mut core, now);
    let latest = state.doctors.latest();
    let current = latest.as_ref().is_some_and(|d| core.tracker.is_current(d, now));
    let alarm = matches!(image, TrayImage::Disconnected | TrayImage::Blocked);
    let due = doctor::auto_due(alarm, current, latest.as_ref(), state.doctors.last_started(), core.lockdown, now);
    core.lockdown = image == TrayImage::Blocked && latest.as_ref().is_some_and(|d| d.exit == 14) && current;
    let up = matches!(&core.status, StatusRead::Run(r) if r.exit == 0);
    drop(core);
    let settled = state.after_join.settled(up, now);
    if due || settled {
        std::thread::spawn({
            let app = app.clone();
            move || if settled { check_fresh(&app) } else { check(&app) }
        });
    }
    let fleet_due = state.fleet_polled.lock().unwrap().is_none_or(|at| at.elapsed() >= devices::FLEET_POLL);
    if fleet_due && state.fleet_gate.try_start() {
        *state.fleet_polled.lock().unwrap() = Some(Instant::now());
        let app = app.clone();
        std::thread::spawn(move || {
            let _release = Release(|| app.state::<AppState>().fleet_gate.finish());
            poll_fleet(&app);
        });
    }
}

fn keep_fleet(app: &AppHandle, scope: u64, read_id: u64, fleet: Option<FleetView>) {
    let state = app.state::<AppState>();
    let mut core = state.core.lock().unwrap();
    if core.fleet.keep(state.domain_calls.scope(), scope, read_id, fleet) {
        redraw(app, &mut core, now_ms());
    }
}

/// Reads the other Macs from the VPS. A failed read shows no list, never an old one.
fn poll_fleet(app: &AppHandle) {
    let state = app.state::<AppState>();
    let Some((scope, enrollment)) = state.domain_calls.enrolled() else {
        let mut core = state.core.lock().unwrap();
        if core.fleet.lost() {
            redraw(app, &mut core, now_ms());
        }
        return;
    };
    let read_id = next_read(&state);
    let read = devices::run(&CancellableRunner(state.quitting.clone()), &state.sidecar, DeviceCall::List, enrollment);
    keep_fleet(app, scope, read_id, match read {
        Ok(DeviceReply::Fleet(fleet)) => Some(fleet),
        _ => None,
    });
}

fn change_mode(app: &AppHandle, mode: DeviceMode) -> Result<DeviceMode, DeviceError> {
    let state = app.state::<AppState>();
    let result = devices::set_mode(&CancellableRunner(state.quitting.clone()), &state.sidecar, mode);
    // AppKit already flipped the check item, so redraw it from what is true.
    state.core.lock().unwrap().driver.invalidate_menu();
    poll(app);
    result
}

fn redraw(app: &AppHandle, core: &mut Core, now: i64) -> TrayImage {
    let state = app.state::<AppState>();
    let doctor = state.doctors.latest();
    let inputs = Inputs {
        status: &core.status,
        doctor: doctor.as_ref(),
        child_pid: core.sup.child_pid(),
        spawned_at: core.sup.spawned_at(),
        now,
        checking: state.doctors.running(),
        open_at_login: core.open_at_login,
        fleet: core.fleet.shown(),
    };
    let model = model::view(&core.tracker, &inputs);
    let mut snapshot = Snapshot::new(&model, &core.status, doctor.as_ref(), core.sup.child_pid());
    snapshot.reduce_transparency = reduce_transparency();
    snapshot.checking = inputs.checking;
    snapshot.fleet = inputs.fleet.cloned();
    snapshot.domains_scope = state.domain_calls.scope();
    core.driver.apply(&model, snapshot, reduce_motion(), &mut TauriSink { app });
    model.image
}

fn redraw_now(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut core = state.core.lock().unwrap();
    redraw(app, &mut core, now_ms());
}

/// Runs doctor once, or joins the run in flight (criterion 49), redrawing for `Checking…`.
fn check(app: &AppHandle) -> Option<Doctor> {
    let state = app.state::<AppState>();
    if state.quitting.load(Ordering::SeqCst) || state.joining.load(Ordering::SeqCst) {
        return None;
    }
    let runner = CancellableRunner(state.quitting.clone());
    let now = now_ms();
    if !state.doctors.try_begin(now) {
        return state.doctors.run(&runner, &state.sidecar, now);
    }
    finish_check(app, now)
}

/// A check that starts now, also when an older one is still running: that one saw the Mac before.
fn check_fresh(app: &AppHandle) -> Option<Doctor> {
    let state = app.state::<AppState>();
    let now = state.doctors.begin_fresh(now_ms);
    finish_check(app, now)
}

fn finish_check(app: &AppHandle, now: i64) -> Option<Doctor> {
    let state = app.state::<AppState>();
    redraw_now(app);
    let result = state.doctors.finish(&CancellableRunner(state.quitting.clone()), &state.sidecar, now);
    redraw_now(app);
    result
}

struct TauriClipboard<'a>(&'a AppHandle);

impl Clipboard for TauriClipboard<'_> {
    fn write(&mut self, text: &str) -> bool {
        self.0.clipboard().write_text(text).is_ok()
    }
}

fn copy_fix_for(app: &AppHandle, hop: &str) -> Result<(), String> {
    let latest = app.state::<AppState>().doctors.latest();
    doctor::copy_fix(&mut TauriClipboard(app), latest.as_ref(), hop)
}

/// Settings…, Set Up… and Review Server Key… (criteria 55, 62, 68, 70).
fn show_settings(app: &AppHandle, view: settings::View) {
    let last = app.state::<AppState>().doctors.last_started();
    let _ = settings::show(&settings::TauriWindows(app), view, last, now_ms(), || {
        let app = app.clone();
        std::thread::spawn(move || check(&app));
    });
}

fn reconnect(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut core = state.core.lock().unwrap();
    if state.quitting.load(Ordering::SeqCst) { return; }
    let Core { sup, spawner, .. } = &mut *core;
    sup.reconnect(now_ms(), spawner);
    redraw(app, &mut core, now_ms());
}

fn quit(app: &AppHandle) {
    let state = app.state::<AppState>();
    state.domain_calls.close(&state.quitting);
}

/// macOS can end the app without Quit (`osascript` quit, Activity Monitor, logout). `RunEvent::Exit`
/// comes just before the process ends, so stop the owned run here or it keeps the tunnel as an orphan.
/// `try_lock`: a redraw can hold `core` while it waits for this thread.
fn stop_on_exit(app: &AppHandle) {
    let state = app.state::<AppState>();
    state.quitting.store(true, Ordering::SeqCst);
    let deadline = now_ms() + STOP_WAIT_MS + 1_000;
    let mut asked = false;
    while now_ms() < deadline {
        if let Ok(mut core) = state.core.try_lock() {
            let Core { sup, spawner, .. } = &mut *core;
            if !asked {
                sup.quit(now_ms());
                asked = true;
            }
            if sup.tick(now_ms(), spawner).exit {
                return;
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Reaps the child, fires restarts and the stop deadline, and exits once Quit has finished.
fn supervise(app: &AppHandle) {
    let mut closing = false;
    loop {
        std::thread::sleep(Duration::from_millis(TICK_MS));
        let state = app.state::<AppState>();
        let mut core = state.core.lock().unwrap();
        let Core { sup, spawner, .. } = &mut *core;
        let now = now_ms();
        if !closing && state.quitting.load(Ordering::SeqCst) {
            sup.quit(now);
            closing = true;
        }
        let tick = sup.tick(now, spawner);
        drop(core);
        if tick.exit && state.domain_calls.drained() && !state.joining.load(Ordering::SeqCst) {
            app.exit(0);
            return;
        }
        if tick.doctor {
            let app = app.clone();
            std::thread::spawn(move || check(&app));
        }
    }
}

#[tauri::command]
async fn get_snapshot(state: tauri::State<'_, AppState>) -> Result<Option<Snapshot>, ()> {
    // Never on the main thread: a redraw holds core while it waits for that thread.
    Ok(state.core.lock().unwrap().driver.snapshot().cloned())
}

#[tauri::command]
async fn run_check(app: AppHandle) -> Result<Doctor, String> {
    tauri::async_runtime::spawn_blocking(move || check(&app))
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "timeout".into())
}

#[tauri::command]
fn copy_fix(app: AppHandle, hop: String) -> Result<(), String> {
    copy_fix_for(&app, &hop)
}

/// Switches the login item, keeps the read-back state and redraws the checkmark (criterion 78).
fn switch_login(app: &AppHandle, enabled: Option<bool>) -> Result<bool, String> {
    let state = app.state::<AppState>();
    let mut core = state.core.lock().unwrap();
    let item = login::Autostart(app);
    let result = login::set(&item, enabled.unwrap_or(!core.open_at_login));
    let read_back = result.as_ref().copied().unwrap_or_else(|_| login::read(&item));
    if enabled.is_none() && read_back == core.open_at_login {
        core.driver.invalidate_menu();
    }
    core.open_at_login = read_back;
    redraw(app, &mut core, now_ms());
    result
}

#[tauri::command]
async fn set_open_at_login(app: AppHandle, enabled: bool) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || switch_login(&app, Some(enabled)))
        .await
        .map_err(|_| "autostart_failed".to_string())?
}

fn domain_sender(window: &tauri::WebviewWindow) -> Result<(), DomainError> {
    if window.url().is_ok_and(|url| domains::settings_sender(window.label(), &url)) {
        Ok(())
    } else {
        Err(ErrorCode::Unavailable.error())
    }
}

async fn call_domains(app: AppHandle, displayed: u64, command: DomainCall) -> Result<DomainView, DomainError> {
    let ticket = app.state::<AppState>().domain_calls.ticket(displayed)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.domain_calls.run(ticket, matches!(command, DomainCall::List), |enrollment| {
            domains::run(&CancellableRunner(state.quitting.clone()), &state.sidecar, command, enrollment)
        })
    }).await.map_err(|_| ErrorCode::Internal.error())?
}

fn domain_payload<'a>(window: &tauri::WebviewWindow, request: &'a tauri::ipc::Request<'_>) -> Result<&'a serde_json::Value, DomainError> {
    domain_sender(window)?;
    match request.body() {
        tauri::ipc::InvokeBody::Json(value) => Ok(value),
        _ => Err(ErrorCode::Unavailable.error()),
    }
}

#[tauri::command]
async fn get_domains(window: tauri::WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<DomainView, DomainError> {
    let payload = domain_payload(&window, &request)?;
    if !payload.as_object().is_some_and(|o| o.len() == 1) { return Err(ErrorCode::Unavailable.error()); }
    call_domains(window.app_handle().clone(), domains::displayed_scope(payload)?, DomainCall::List).await
}

#[tauri::command]
async fn edit_domain(window: tauri::WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<DomainView, DomainError> {
    let edit = domains::edit_request(domain_payload(&window, &request)?)?;
    call_domains(window.app_handle().clone(), edit.scope, DomainCall::Edit(edit)).await
}

#[tauri::command]
async fn retry_domain_edit(window: tauri::WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<DomainView, DomainError> {
    let retry = domains::retry_request(domain_payload(&window, &request)?)?;
    call_domains(window.app_handle().clone(), retry.scope, DomainCall::Retry(retry)).await
}

fn device_payload<'a>(window: &tauri::WebviewWindow, request: &'a tauri::ipc::Request<'_>, fields: usize) -> Result<&'a serde_json::Value, DeviceError> {
    let value = domain_payload(window, request).map_err(|_| DeviceCode::Unavailable)?;
    if value.as_object().is_some_and(|o| o.len() == fields) { Ok(value) } else { Err(DeviceCode::Unavailable.into()) }
}

async fn call_devices(app: AppHandle, payload: serde_json::Value, call: DeviceCall) -> Result<DeviceReply, DeviceError> {
    let of = |e: DomainError| DeviceError::from(if e.code == ErrorCode::Conflict { DeviceCode::Conflict } else { DeviceCode::Unavailable });
    let scope = domains::displayed_scope(&payload).map_err(of)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let ticket = state.domain_calls.ticket(scope).map_err(of)?;
        let list = matches!(call, DeviceCall::List);
        let started = next_read(&state);
        let reply = state.domain_calls.run(ticket, list, |enrollment| {
            Ok(devices::run(&CancellableRunner(state.quitting.clone()), &state.sidecar, call, enrollment))
        }).map_err(of)??;
        if let DeviceReply::Fleet(fleet) = &reply {
            // A change is newer than any read still under way.
            let read_id = if list { started } else { next_read(&state) };
            keep_fleet(&app, scope, read_id, Some(fleet.clone()));
        }
        Ok(reply)
    }).await.map_err(|_| DeviceCode::Unavailable)?
}

async fn call_fleet(app: AppHandle, payload: serde_json::Value, call: DeviceCall) -> Result<FleetView, DeviceError> {
    match call_devices(app, payload, call).await? {
        DeviceReply::Fleet(fleet) => Ok(fleet),
        DeviceReply::Invite(_) => Err(DeviceCode::Unavailable.into()),
    }
}

fn device_id(payload: &serde_json::Value) -> Result<String, DeviceError> {
    payload["deviceId"].as_str().filter(|id| devices::valid_id(id)).map(String::from).ok_or_else(|| DeviceCode::InvalidDevice.into())
}

#[tauri::command]
async fn get_devices(window: tauri::WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<FleetView, DeviceError> {
    let payload = device_payload(&window, &request, 1)?.clone();
    call_fleet(window.app_handle().clone(), payload, DeviceCall::List).await
}

#[tauri::command]
async fn promote_device(window: tauri::WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<FleetView, DeviceError> {
    let payload = device_payload(&window, &request, 2)?.clone();
    let id = device_id(&payload)?;
    call_fleet(window.app_handle().clone(), payload, DeviceCall::Promote(id)).await
}

#[tauri::command]
async fn revoke_device(window: tauri::WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<FleetView, DeviceError> {
    let payload = device_payload(&window, &request, 2)?.clone();
    let id = match payload["deviceId"].as_str() {
        Some(id) if devices::valid_invite(id) => id.to_string(),
        _ => device_id(&payload)?,
    };
    call_fleet(window.app_handle().clone(), payload, DeviceCall::Revoke(id)).await
}

#[tauri::command]
async fn invite_device(window: tauri::WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<Invite, DeviceError> {
    let payload = device_payload(&window, &request, 3)?.clone();
    let name = payload["name"].as_str().filter(|name| devices::valid_name(name)).ok_or(DeviceCode::InvalidName)?.to_string();
    let role: DeviceRole = serde_json::from_value(payload["role"].clone()).map_err(|_| DeviceCode::Unavailable)?;
    let app = window.app_handle().clone();
    match call_devices(app.clone(), payload, DeviceCall::Invite { name, role }).await? {
        DeviceReply::Invite(invite) => {
            *app.state::<AppState>().invite.lock().unwrap() = Some(invite.clone());
            Ok(invite)
        }
        DeviceReply::Fleet(_) => Err(DeviceCode::Unavailable.into()),
    }
}

/// Copies the invite the app itself made; the webview cannot choose the text.
#[tauri::command]
fn copy_invite(window: tauri::WebviewWindow, command: bool) -> Result<(), DeviceError> {
    domain_sender(&window).map_err(|_| DeviceCode::Unavailable)?;
    let app = window.app_handle();
    let state = app.state::<AppState>();
    let invite = state.invite.lock().unwrap();
    let invite = invite.as_ref().ok_or(DeviceCode::Unavailable)?;
    let copied = TauriClipboard(app).write(if command { &invite.join_command } else { &invite.code });
    if copied { Ok(()) } else { Err(DeviceCode::Unavailable.into()) }
}

#[tauri::command]
async fn set_mode(window: tauri::WebviewWindow, mode: DeviceMode) -> Result<DeviceMode, DeviceError> {
    domain_sender(&window).map_err(|_| DeviceCode::Unavailable)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || change_mode(&app, mode)).await.map_err(|_| DeviceCode::Unavailable)?
}

#[tauri::command]
async fn join_server(window: tauri::WebviewWindow, code: String) -> Result<bool, DeviceError> {
    domain_sender(&window).map_err(|_| DeviceCode::Unavailable)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        if state.joining.swap(true, Ordering::SeqCst) {
            return Err(DeviceCode::Running.into());
        }
        let joined = {
            let _release = Release(|| state.joining.store(false, Ordering::SeqCst));
            devices::join(&CancellableRunner(state.quitting.clone()), &state.sidecar, &code)
        };
        state.after_join.finish(&joined, || reconnect(&app), || {
            poll(&app);
            matches!(state.core.lock().unwrap().status, StatusRead::Run(_))
        });
        joined
    }).await.map_err(|_| DeviceCode::Unavailable)?
}

pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_clipboard_manager::init());
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(login::plugin());
    builder
        .invoke_handler(tauri::generate_handler![
            get_snapshot, run_check, copy_fix, set_open_at_login, get_domains, edit_domain, retry_domain_edit,
            get_devices, invite_device, promote_device, revoke_device, copy_invite, set_mode, join_server,
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let exe = std::env::current_exe()?;
            #[cfg(target_os = "macos")]
            app.manage(login::MacLogin::new(app.path().home_dir().ok().as_deref(), &exe));
            let program = sidecar::sidecar_path(&exe);
            app.manage(AppState {
                core: Mutex::new(Core {
                    tracker: Tracker::default(),
                    status: StatusRead::Unreadable,
                    driver: Driver::default(),
                    sup: Supervisor::default(),
                    spawner: ProcessSpawner { program: program.clone() },
                    lockdown: false,
                    open_at_login: login::read(&login::Autostart(app.handle())),
                    fleet: FleetList::default(),
                    status_seen: 0,
                }),
                gate: PollGate::default(),
                domain_calls: DomainCalls::default(),
                doctors: Doctors::default(),
                quitting: Arc::new(AtomicBool::new(false)),
                sidecar: program,
                fleet_gate: PollGate::default(),
                fleet_polled: Mutex::new(None),
                reads: AtomicU64::new(0),
                joining: AtomicBool::new(false),
                after_join: AfterJoin::default(),
                invite: Mutex::new(None),
                timer_generation: Arc::new(AtomicU64::new(0)),
            });
            TrayIconBuilder::with_id(TRAY_ID)
                .icon(image(Icon::State(TrayImage::Disconnected)))
                .icon_as_template(true)
                .show_menu_on_left_click(true)
                .menu(&build_menu(app.handle(), &[])?)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "quit" => quit(app),
                    "reconnect" => {
                        let app = app.clone();
                        std::thread::spawn(move || reconnect(&app));
                    }
                    "run_check" => {
                        let app = app.clone();
                        std::thread::spawn(move || check(&app));
                    }
                    "copy_fix" => {
                        let latest = app.state::<AppState>().doctors.latest();
                        if let Some(hop) = latest.as_ref().and_then(Doctor::first_failing) {
                            let _ = copy_fix_for(app, &hop.hop.clone());
                        }
                    }
                    "open_at_login" => {
                        // Poll redraws can hold core while waiting for AppKit on this thread.
                        let app = app.clone();
                        std::thread::spawn(move || switch_login(&app, None));
                    }
                    id @ ("mode_active" | "mode_monitor") => {
                        let mode = if id == "mode_active" { DeviceMode::Active } else { DeviceMode::Monitor };
                        let app = app.clone();
                        std::thread::spawn(move || change_mode(&app, mode));
                    }
                    "settings" => show_settings(app, settings::View::Status),
                    "set_up" => show_settings(app, settings::View::SetUp),
                    "review_key" => show_settings(app, settings::View::Server),
                    _ => {}
                })
                .build(app)?;
            let handle = app.handle().clone();
            std::thread::spawn(move || supervise(&handle));
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                let state = handle.state::<AppState>();
                if state.gate.try_start() {
                    let app = handle.clone();
                    std::thread::spawn(move || {
                        poll(&app);
                        app.state::<AppState>().gate.finish();
                    });
                }
                std::thread::sleep(Duration::from_millis(POLL_MS));
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building social-tunnel")
        .run(|app, event| {
            settings::keep_running(&event);
            if let tauri::RunEvent::Exit = event {
                stop_on_exit(app);
            }
        });
}
