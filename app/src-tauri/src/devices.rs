//! The enrolled Macs, as the CLI reports them. The CLI and the VPS decide; this only checks shapes.

use crate::domains::EnrollmentToken;
use crate::sidecar::{self, CallOutput, Runner, SidecarCall};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::Path;
use std::time::Duration;

/// How often the tray asks the VPS about the other Macs.
pub const FLEET_POLL: Duration = Duration::from_secs(15);
pub const DEVICES_TIMEOUT: Duration = Duration::from_secs(9);
pub const MODE_TIMEOUT: Duration = Duration::from_secs(10);
/// Connect, then a full doctor run of up to 120 s.
pub const JOIN_TIMEOUT: Duration = Duration::from_secs(150);
pub const DEVICES_STDOUT: usize = 64 * 1024;
pub const JOIN_ENV: &str = "SOCIAL_TUNNEL_JOIN_CODE";
const MAX_DEVICES: usize = 4;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeviceMode {
    Active,
    Monitor,
}

impl DeviceMode {
    pub fn name(self) -> &'static str {
        match self {
            DeviceMode::Active => "active",
            DeviceMode::Monitor => "monitor",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeviceRole {
    Primary,
    Fallback,
}

impl DeviceRole {
    pub fn name(self) -> &'static str {
        match self {
            DeviceRole::Primary => "primary",
            DeviceRole::Fallback => "fallback",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeviceState {
    Active,
    Standby,
    Monitor,
    Offline,
}

impl DeviceState {
    pub fn name(self) -> &'static str {
        match self {
            DeviceState::Active => "active",
            DeviceState::Standby => "standby",
            DeviceState::Monitor => "monitor",
            DeviceState::Offline => "offline",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceView {
    pub id: String,
    pub name: String,
    pub slot: String,
    pub port: u16,
    pub priority: u64,
    pub role: DeviceRole,
    pub state: DeviceState,
    pub last_heartbeat: Option<String>,
    pub last_proof: Option<String>,
    #[serde(rename = "self")]
    pub this_mac: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InviteView {
    pub id: String,
    pub name: String,
    pub role: DeviceRole,
    pub slot: String,
    pub expires_at: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RouteState {
    Applied,
    Pending,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RouteView {
    pub state: RouteState,
    pub ports: Vec<u16>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DomainCount {
    pub revision: u64,
    pub count: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FleetView {
    pub devices: Vec<DeviceView>,
    pub invites: Vec<InviteView>,
    pub active_device: Option<String>,
    pub active_proven: bool,
    pub route: RouteView,
    pub domains: DomainCount,
    pub free_slots: u64,
}

impl FleetView {
    pub fn routing(&self) -> Option<&DeviceView> {
        self.devices.iter().find(|d| Some(&d.id) == self.active_device.as_ref())
    }
}

/// The Macs the tray and Settings show, with the enrollment scope they were read under.
#[derive(Default)]
pub struct FleetList {
    shown: Option<(u64, FleetView)>,
    /// The newest read already shown; an older one that ends later is dropped.
    seen: u64,
}

impl FleetList {
    pub fn shown(&self) -> Option<&FleetView> {
        self.shown.as_ref().map(|(_, fleet)| fleet)
    }

    /// Drops a list read under another enrollment; true when it did.
    pub fn enrolled_in(&mut self, scope: u64) -> bool {
        self.shown.as_ref().is_some_and(|(at, _)| *at != scope) && self.lost()
    }

    /// The enrollment is gone; true when there was a list to drop.
    pub fn lost(&mut self) -> bool {
        self.shown.take().is_some()
    }

    /// Takes a finished read begun under `scope`, unless `current` is another one or a newer read ended first.
    pub fn keep(&mut self, current: u64, scope: u64, read_id: u64, fleet: Option<FleetView>) -> bool {
        if scope != current || read_id < self.seen {
            return false;
        }
        self.seen = read_id;
        self.shown = fleet.map(|fleet| (scope, fleet));
        true
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub code: String,
    pub join_command: String,
    pub name: String,
    pub role: DeviceRole,
    pub port: u16,
    pub expires_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeviceCall {
    List,
    Invite { name: String, role: DeviceRole },
    Promote(String),
    Revoke(String),
}

impl DeviceCall {
    fn name(&self) -> &'static str {
        match self {
            DeviceCall::List => "list",
            DeviceCall::Invite { .. } => "invite",
            DeviceCall::Promote(_) => "promote",
            DeviceCall::Revoke(_) => "revoke",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeviceReply {
    Fleet(FleetView),
    Invite(Invite),
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeviceCode {
    InvalidName,
    InvalidDevice,
    InvalidCode,
    UnknownDevice,
    LastDevice,
    NoFreeSlot,
    InviteInvalid,
    SetupRequired,
    Unauthorized,
    Conflict,
    Limit,
    Unavailable,
    HostKeyMismatch,
    AlreadyConfigured,
    UnsafeDirectory,
    NotReady,
    Running,
    /// The mode is saved, and the running tunnel has not switched yet.
    NotApplied,
    ConfigInvalid,
    Internal,
    /// Join hit its time limit, so this Mac may or may not have joined.
    TimedOut,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
pub struct DeviceError {
    pub code: DeviceCode,
}

impl From<DeviceCode> for DeviceError {
    fn from(code: DeviceCode) -> Self {
        DeviceError { code }
    }
}

const UNAVAILABLE: DeviceError = DeviceError { code: DeviceCode::Unavailable };

/// The CLI's device name rule (`src/device-protocol.ts`).
pub fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(char::is_alphanumeric)
        && chars.all(|c| c.is_alphanumeric() || " ._'’()-".contains(c))
        && name.trim() == name
        && name.chars().count() <= 40
}

pub fn valid_id(id: &str) -> bool {
    tagged("d-", id)
}

/// An unused invite, which can be cancelled.
pub fn valid_invite(id: &str) -> bool {
    tagged("i-", id)
}

fn tagged(prefix: &str, id: &str) -> bool {
    id.strip_prefix(prefix).is_some_and(|hex| hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

/// Shape only: the CLI reads the code itself.
pub fn valid_code(code: &str) -> bool {
    code.len() <= 2048
        && code.strip_prefix("stj1.").is_some_and(|body| !body.is_empty() && body.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
}

fn object(out: &CallOutput, command: &str) -> Option<(i32, Map<String, Value>)> {
    if out.timed_out || out.overflow || out.stdout.len() > DEVICES_STDOUT {
        return None;
    }
    let Ok(Value::Object(mut o)) = serde_json::from_slice::<Value>(&out.stdout) else { return None };
    (o.remove("command")?.as_str()? == command).then_some((out.exit?, o))
}

fn failure(o: &mut Map<String, Value>) -> DeviceError {
    o.remove("error")
        .and_then(|e| e.get("code").cloned())
        .and_then(|code| serde_json::from_value::<DeviceCode>(code).ok())
        .map_or(UNAVAILABLE, DeviceError::from)
}

fn fleet(o: Map<String, Value>) -> Option<FleetView> {
    let view: FleetView = serde_json::from_value(Value::Object(o)).ok()?;
    let sound = view.devices.len() <= MAX_DEVICES
        && view.route.ports.len() <= MAX_DEVICES
        && view.devices.iter().enumerate().all(|(i, d)| d.priority == i as u64 + 1 && valid_id(&d.id) && valid_name(&d.name))
        && view.devices.iter().filter(|d| d.this_mac).count() <= 1
        && view.invites.iter().all(|i| valid_name(&i.name))
        && (view.active_device.is_none() || view.routing().is_some());
    sound.then_some(view)
}

pub fn read_reply(out: &CallOutput, call: &DeviceCall) -> Result<DeviceReply, DeviceError> {
    let (exit, mut o) = object(out, "devices").ok_or(UNAVAILABLE)?;
    let ok = o.remove("ok").and_then(|v| v.as_bool());
    let action = o.remove("action");
    if ok != Some(true) || exit != 0 {
        return Err(if ok == Some(false) && exit != 0 { failure(&mut o) } else { UNAVAILABLE });
    }
    if action.as_ref().and_then(Value::as_str) != Some(call.name()) {
        return Err(UNAVAILABLE);
    }
    if !matches!(call, DeviceCall::Invite { .. }) {
        return fleet(o).map(DeviceReply::Fleet).ok_or(UNAVAILABLE);
    }
    let text = |v: Option<&Value>| v.and_then(Value::as_str).map(String::from);
    let read = || -> Option<Invite> {
        let code = text(o.get("code")).filter(|code| valid_code(code))?;
        let view: Map<String, Value> = o.get("invite")?.as_object()?.clone();
        Some(Invite {
            join_command: text(o.get("joinCommand")).filter(|cmd| *cmd == format!("{JOIN_ENV}={code} social-tunnel join"))?,
            code,
            name: text(view.get("name")).filter(|name| valid_name(name))?,
            role: serde_json::from_value(view.get("role")?.clone()).ok()?,
            port: u16::try_from(view.get("port")?.as_u64()?).ok()?,
            expires_at: text(view.get("expiresAt"))?,
        })
    };
    read().map(DeviceReply::Invite).ok_or(UNAVAILABLE)
}

pub fn run(runner: &dyn Runner, program: &Path, call: DeviceCall, enrollment: EnrollmentToken) -> Result<DeviceReply, DeviceError> {
    let sidecar = SidecarCall::Devices(call.clone(), enrollment);
    let out = sidecar::call(runner, program, &sidecar, None, DEVICES_TIMEOUT, DEVICES_STDOUT).map_err(|_| match call {
        DeviceCall::Invite { .. } => DeviceCode::InvalidName,
        _ => DeviceCode::InvalidDevice,
    })?;
    read_reply(&out, &call)
}

/// Saves the mode and waits for a live run to apply it.
pub fn set_mode(runner: &dyn Runner, program: &Path, mode: DeviceMode) -> Result<DeviceMode, DeviceError> {
    let out = sidecar::call(runner, program, &SidecarCall::Mode(mode), None, MODE_TIMEOUT, DEVICES_STDOUT).map_err(|_| UNAVAILABLE)?;
    let (exit, mut o) = object(&out, "mode").ok_or(UNAVAILABLE)?;
    if exit == 0 && o.get("ok") == Some(&Value::Bool(true)) && o.get("mode").and_then(Value::as_str) == Some(mode.name()) {
        Ok(mode)
    } else if o.get("mode").and_then(Value::as_str) == Some(mode.name()) {
        Err(DeviceCode::NotApplied.into())
    } else {
        Err(failure(&mut o))
    }
}

/// True when this Mac joined and every hop passed; false when it joined but a hop failed.
/// The code travels in the environment, so it never shows in a process list.
pub fn join(runner: &dyn Runner, program: &Path, code: &str) -> Result<bool, DeviceError> {
    if !valid_code(code) {
        return Err(DeviceCode::InvalidCode.into());
    }
    let args = sidecar::argv(&SidecarCall::Join, None).map_err(|_| UNAVAILABLE)?;
    let out = runner.run_with_env(program, &args, (JOIN_ENV, code), JOIN_TIMEOUT, DEVICES_STDOUT);
    if out.timed_out {
        return Err(DeviceCode::TimedOut.into());
    }
    let (exit, mut o) = object(&out, "join").ok_or(UNAVAILABLE)?;
    if o.get("joined") == Some(&Value::Bool(true)) {
        return Ok(exit == 0);
    }
    Err(failure(&mut o))
}
