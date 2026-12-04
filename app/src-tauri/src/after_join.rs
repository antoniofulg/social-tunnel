//! What the app does once a join has ended: start the tunnel, then check it when it is up.

use crate::devices::{DeviceCode, DeviceError};
use std::sync::Mutex;

/// The check after a join. The server needs a few seconds to see a new tunnel, so it waits that long.
#[derive(Default)]
pub struct CheckWhenUp {
    up_since: Option<i64>,
}

impl CheckWhenUp {
    pub const SETTLE_MS: i64 = 10_000;

    pub fn due(&mut self, up: bool, now: i64) -> bool {
        self.up_since = if up { self.up_since.or(Some(now)) } else { None };
        self.up_since.is_some_and(|since| now - since >= Self::SETTLE_MS)
    }
}

/// Set by a join: check once its tunnel is up. Earlier, the check and `run` would want the same port.
#[derive(Default)]
pub struct AfterJoin(Mutex<Option<CheckWhenUp>>);

impl AfterJoin {
    /// `poll` reads the status and says whether this Mac is set up.
    pub fn finish(&self, joined: &Result<bool, DeviceError>, reconnect: impl Fn(), poll: impl Fn() -> bool) {
        let timed_out = joined.as_ref().is_err_and(|e| e.code == DeviceCode::TimedOut);
        if joined.is_ok() || timed_out {
            *self.0.lock().unwrap() = Some(CheckWhenUp::default());
        }
        // The tunnel may have stopped for the old server's key; that no longer counts.
        if joined.is_ok() {
            reconnect();
        }
        // Also after a failure: a join cut off by the time limit may still have finished.
        if poll() && timed_out {
            reconnect();
        }
    }

    /// True once, when the tunnel has been up long enough after a join.
    pub fn settled(&self, up: bool, now: i64) -> bool {
        let mut wanted = self.0.lock().unwrap();
        let settled = wanted.as_mut().is_some_and(|w| w.due(up, now));
        if settled {
            *wanted = None;
        }
        settled
    }
}
