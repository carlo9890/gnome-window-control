// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! How a command reports failure.
//!
//! A failure has one of two shapes, and the tests pin both:
//!
//!   Fail::error  -> "Error: ..." on stderr
//!   Fail::plain  -> the message on stdout
//!
//! `EXIT_NOT_FOUND` and `EXIT_REFUSED` are always `Fail::plain`.
//!
//! Its exit code classifies it, so a caller can tell "no such window" from
//! "the shell refused" from "the shell never answered" without matching
//! English prose. `EXIT_ERROR` is the default for everything unclassified,
//! usage errors above all.

use std::fmt;
use std::io::{IsTerminal, Write};

const RED: &str = "\x1b[31m";
const RESET: &str = "\x1b[0m";

// docs/user-guide/wctl.md and the help text describe each EXIT_* code: change
// the three together.

/// Anything not classified below: a usage error, a malformed reply, an
/// ambiguous selector. The default.
pub const EXIT_ERROR: i32 = 1;
/// The window, workspace or monitor the command names does not exist.
pub const EXIT_NOT_FOUND: i32 = 2;
/// The target exists and the shell declined to act on it -- a frame pinned by
/// maximize, fullscreen or tiling, a window mutter holds on all workspaces,
/// one it does not let minimize, or a hidden one that cannot take the focus.
pub const EXIT_REFUSED: i32 = 3;
/// The reply did not arrive in time: `wait` expired, or the shell's main loop
/// is wedged.
pub const EXIT_TIMEOUT: i32 = 4;
/// The extension is not usable: nothing is serving the interface, or what the
/// shell has loaded is a version this wctl cannot rely on or lacks a capability
/// the command needs. All have the same fix -- install the matching extension
/// and restart the shell -- which is why they share a code.
pub const EXIT_NO_EXTENSION: i32 = 5;

/// Which stream the message belongs on.
enum Stream {
    /// stderr, with the "Error:" prefix, red when stdout is a terminal.
    Stderr,
    /// stdout, verbatim.
    Stdout,
}

pub struct Fail {
    message: String,
    stream: Stream,
    code: i32,
}

impl Fail {
    pub fn error(msg: impl Into<String>) -> Self {
        Fail {
            message: msg.into(),
            stream: Stream::Stderr,
            code: EXIT_ERROR,
        }
    }

    pub fn plain(msg: impl Into<String>) -> Self {
        Fail {
            message: msg.into(),
            stream: Stream::Stdout,
            code: EXIT_ERROR,
        }
    }

    /// Classify this failure with one of the `EXIT_*` codes.
    pub fn with_code(mut self, code: i32) -> Self {
        self.code = code;
        self
    }

    pub fn code(&self) -> i32 {
        self.code
    }

    #[cfg(test)]
    pub fn is_plain(&self) -> bool {
        matches!(self.stream, Stream::Stdout)
    }

    /// Write the message on the right stream and return the process exit code.
    pub fn report(&self) -> i32 {
        match self.stream {
            Stream::Stderr => {
                let color = std::io::stdout().is_terminal();
                let mut err = std::io::stderr();
                if color {
                    let _ = writeln!(err, "{RED}Error:{RESET} {}", self.message);
                } else {
                    let _ = writeln!(err, "Error: {}", self.message);
                }
            }
            Stream::Stdout => println!("{}", self.message),
        }
        self.code
    }
}

impl fmt::Debug for Fail {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Fail({}, exit {})", self.message, self.code)
    }
}

impl fmt::Display for Fail {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

pub type Result<T> = std::result::Result<T, Fail>;

pub fn missing_argument(option: &str) -> Fail {
    Fail::error(format!("Option {option} requires an argument"))
}

pub fn not_found(id: u64) -> Fail {
    Fail::plain(format!("Window not found: {id}")).with_code(EXIT_NOT_FOUND)
}
