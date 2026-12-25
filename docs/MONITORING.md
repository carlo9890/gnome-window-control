# Monitoring

## Logs

```bash
journalctl --user -b -g "Window Control|JS ERROR|window-control@carlo9890" -n 50 --no-pager
```

- Add `-f` to follow, only in a terminal you watch: it does not return.
- `Window Control` tags every line the extension writes.
- GJS logs an uncaught error untagged, as `JS ERROR` or `Unhandled promise
  rejection`, for GNOME Shell and every extension. It is this extension's only
  when its stack trace names a file under `window-control@carlo9890.github.io/`.
- `journalctl --user` shows the main session only. A nested or headless shell
  writes a new log file per run; its start script prints the path.

## Levels

GLib's journald writer drops `debug` and `info` unless `G_MESSAGES_DEBUG` is
set in the shell's environment.

The per-call trace is `console.debug()`. To see it, start the shell with the
variable: `G_MESSAGES_DEBUG=all ./scripts/start-nested.sh` (or
`start-headless.sh`). The main session gets it only at login, so use a nested
or headless shell ([RUNNING.md](RUNNING.md)). Which level a line may use is in
[REVIEWING.md](REVIEWING.md).

## What a wctl error means

| wctl shows | Cause |
|---|---|
| "Cannot connect to the session bus" | wctl reached no bus. Compare `DBUS_SESSION_BUS_ADDRESS` with the address in the message before you touch the extension. |
| A D-Bus timeout on `wctl wait` | On GNOME 45-49, the wait handler threw and GJS sent no reply. The `JS ERROR` line names the cause. |

`cli/src/dbus.rs` maps every other error to its message, and the ERRORS block of
`dbus-interface.js` says what each name means. For
`org.gnome.gjs.JSError.<name>`, a handler threw: grep the log for
`JS ERROR: Exception in method call`. A thrown `GLib.Error`
goes to the caller as its own GError, with no log line.

## A silent no-op

A method that answers `false` writes no line at the default levels: read the
`console.debug()` trace. A bare `-> false` there means that mutter declined the
change.
