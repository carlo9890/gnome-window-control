// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! Block until a matching window is shown, then print its ID.
//!
//! The extension defers the D-Bus reply until mutter has mapped and placed the
//! window. That matters: a geometry command on a window that exists but is not
//! yet shown is overridden by the initial placement, which is exactly the
//! "launch, then place" script this command exists for.

use std::time::Duration;

use crate::commands::CLIENT_GRACE_SECONDS;
use crate::fail::{Fail, Result, EXIT_TIMEOUT};
use crate::geometry::is_positive_integer;
use crate::model::Ctx;
use crate::selector::{self, Kind};

const USAGE: &str =
    "Usage: wctl wait -c <CLASS> | -t <TITLE> | -s <SUBSTR> | -p <PID> [--timeout <SECONDS>]";

pub fn wait(ctx: &mut Ctx, args: &[String]) -> Result<()> {
    let mut wanted: Option<(Kind, &str)> = None;
    let mut timeout = "10";

    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--timeout" {
            let Some(value) = args.next() else {
                return Err(Fail::error("Option --timeout requires a value"));
            };
            timeout = value;
            continue;
        }
        let Some(kind) = selector::kind_for_option(arg) else {
            return Err(Fail::error(USAGE));
        };
        let Some(value) = args.next() else {
            return Err(Fail::error(format!("Option {arg} requires an argument")));
        };
        if wanted.replace((kind, value)).is_some() {
            return Err(Fail::error(USAGE));
        }
    }

    let Some((kind, value)) = wanted else {
        return Err(Fail::error(USAGE));
    };
    // The extension validates these too, but a bad value reported from here
    // costs no bus call, and an impossible PID would otherwise block for the
    // whole timeout before being reported as "timed out".
    selector::validate_value(kind, value)?;

    let seconds = parse_timeout(timeout)?;
    let client_bound = Duration::from_secs(seconds as u64 + CLIENT_GRACE_SECONDS);

    let id = ctx
        .bus
        .wait_for_window(kind.name(), value, seconds * 1000, client_bound)?;

    if id == 0 {
        return Err(Fail::error(format!(
            "Timed out after {seconds}s waiting for a window ({kind}: {value})"
        ))
        .with_code(EXIT_TIMEOUT));
    }

    println!("{id}");
    Ok(())
}

fn parse_timeout(token: &str) -> Result<i32> {
    let seconds = if is_positive_integer(token) {
        token.parse::<i32>().ok()
    } else {
        None
    };
    // A timeout large enough to overflow the millisecond argument is refused
    // here rather than by the extension.
    seconds
        .filter(|s| s.checked_mul(1000).is_some())
        .ok_or_else(|| Fail::error("Timeout must be a positive number of seconds"))
}
