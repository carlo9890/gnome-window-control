// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// The console lines the extension logs, recorded for the checks.

import GLib from 'gi://GLib';

// Every console line, with its GLib level, so a check can assert the level a
// line is logged at. A line above debug level still reaches stderr.
export const consoleLines = [];
GLib.log_set_writer_func((level, fields) => {
    const message = new TextDecoder().decode(fields.MESSAGE);
    consoleLines.push({ level, message });
    if (level !== GLib.LogLevelFlags.LEVEL_DEBUG)
        printerr(message);
    return GLib.LogWriterOutput.HANDLED;
});

// The console.log() lines (journald priority 5, visible by default) logged
// since `from`, an index into consoleLines.
export function noticesSince(from) {
    return consoleLines.slice(from)
        .filter(line => line.level === GLib.LogLevelFlags.LEVEL_MESSAGE)
        .map(line => line.message);
}

// GLib's critical for a source removed twice, or never added, since `from`.
export function unknownSourceRemovals(from) {
    return consoleLines.slice(from)
        .filter(line => /^Source ID \d+ was not found when attempting to remove it/.test(line.message))
        .length;
}
