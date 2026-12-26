# Overview

A findability map: where things live, and how to search for them. Each
module's header comment says what it holds.

## Layout

| Path | Holds |
|---|---|
| `window-control@carlo9890.github.io/` | The extension. The directory name is the `uuid` in `metadata.json`. |
| `…/extension.js` | `enable()` and `disable()`: starts and stops the parts below, and follows the lock screen. [0003](decisions/0003-the-d-bus-interface-and-the-rules-stay-up-while-the-session-is-locked.md) |
| `…/dbus-interface.js` | The D-Bus interface XML, and the errors each method raises by name. [0001](decisions/0001-the-d-bus-interface-offers-geometry-primitives-and-no-layout.md), [0002](decisions/0002-the-d-bus-interface-has-no-access-control.md), [0005](decisions/0005-the-geometry-methods-applyrules-and-the-wait-methods-raise-named-d-bus-errors.md) |
| `…/dbus-service.js` | `WindowControlService`: every D-Bus handler, and `CAPABILITIES`. [0008](decisions/0008-a-client-learns-what-the-extension-supports-from-a-capability-name.md) |
| `…/rules.js` | `WindowRules`: places each new window by the rules files; `ApplyRules` calls it. [0001](decisions/0001-the-d-bus-interface-offers-geometry-primitives-and-no-layout.md) |
| `…/rules-files.js` | Reads `rules.json` and the `rules.d` drop-ins. GNOME Shell and the preferences process load it. |
| `…/rules-format.js` | The rules grammar and the tile grid. Imports nothing, so plain `gjs` and the preferences process load it. [0007](decisions/0007-the-rules-json-grammar-has-two-implementations-pinned-to-one-vector-file.md) |
| `…/window-helpers.js` | `WindowPlacer`, the one path for a frame request; the helpers shared by the modules above. |
| `…/keybindings.js` | `WindowKeybindings`: the shortcuts. The keys are in `schemas/`. |
| `…/overlay.js` | `WindowOverlays`: the windows a rule makes overlays. |
| `…/indicator.js` | The top-bar icon and its menu. |
| `…/shortcut-list.js` | The shortcuts in numpad order with their names, and their accelerator text. Imports nothing, so GNOME Shell and the preferences process load it. |
| `…/prefs.js`, `…/prefs/` | The preferences window. It runs in its own process, not in GNOME Shell. |
| `cli/src/main.rs` | `wctl` dispatch, argument parsing, `COMMANDS`, `MIN_EXTENSION_VERSION`. [0009](decisions/0009-the-wctl-argument-parser-and-completion-scripts-are-written-by-hand.md) |
| `cli/src/dbus.rs` | The D-Bus client and the map from a D-Bus error to a message and an exit code. [0005](decisions/0005-the-geometry-methods-applyrules-and-the-wait-methods-raise-named-d-bus-errors.md) |
| `cli/src/model.rs`, `cli/src/fail.rs` | The window document and the per-command context; a failure with its stream and its `EXIT_*` code. |
| `cli/src/geometry.rs`, `cli/src/table.rs` | The placement tokens and the tile grid; the plain-text tables. |
| `cli/src/selector.rs` | The window selector: parse without the bus, then look up. |
| `cli/src/rules.rs` | The rules grammar, second implementation, and which rule shadows which. [0007](decisions/0007-the-rules-json-grammar-has-two-implementations-pinned-to-one-vector-file.md) |
| `cli/src/rules_files.rs` | The rules files on disk: load order, folder lock, write. |
| `cli/src/commands/` | One module per command group, with its capability gates. [0008](decisions/0008-a-client-learns-what-the-extension-supports-from-a-capability-name.md) |
| `cli/src/help.rs`, `cli/completions/` | The help text and the bash and zsh completions, written by hand. |
| `cli/tests/` | The tests that run the `wctl` binary, one file per subject. `fake_extension.rs` serves a fake of the extension on a private bus. |
| `scripts/` | Build, release, version checks, the nested and headless shell starts. `demo/` records the guide's GIFs. |
| `tests/` | The test suites. `vectors/rules-spec.json` pins the rules grammar for both implementations. `runner-lib.sh` holds the logic and the suite list that the two runners share. |
| [`docs/specs/RULES-JSON.md`](specs/RULES-JSON.md) | The rules file format. |
| `docs/user-guide/` | The user guide. `README.md` is the product page that links it. |
| `docs/images/` | The guide images, the demo GIFs and the listing icon. `generate.py` writes the SVGs and `render.js` renders one to a PNG. |
| `mkdocs.yml`, `site/`, `scripts/build-site.sh` | The GitHub Pages site, built from `README.md` and `docs/user-guide/`. `site/` holds its stylesheet and the home page hero. |
| `install-wctl.sh` | The `wctl` installer. |

## Where else a concept lives

| Concept | Lives in | Decision |
|---|---|---|
| One code base for every GNOME version from 45 | `window-helpers.js` (maximize API detection) | [0006](decisions/0006-one-extension-serves-every-gnome-shell-version-from-45.md) |
| `wctl` release binary | `build:musl` in `.mise.toml` | [0004](decisions/0004-the-wctl-release-asset-is-one-static-binary-with-no-runtime-dependencies.md) |

## Finding things

```bash
X=window-control@carlo9890.github.io
grep -n 'method name=' $X/dbus-interface.js              # every D-Bus method and its signature
grep -nE '^\s+<Method>(Async)?\(' $X/dbus-service.js     # the handler of one method
sed -n '/pub const COMMANDS/,/^];/p' cli/src/main.rs     # every wctl command
grep -rn '"<command>" =>' cli/src/main.rs cli/src/commands/   # a command's dispatch and its subcommands
grep -n '^pub fn' cli/src/geometry.rs cli/src/selector.rs     # the pure helpers the unit tests cover
grep -rn 'decisions/<NNNN>' docs $X cli                  # every citation of one record
```

The interface XML is the D-Bus contract; trust it over the method table in
`docs/user-guide/dbus.md`.

## External resources

| Resource | URL |
|----------|-----|
| Releases | https://github.com/carlo9890/gnome-window-control/releases |
| Docs site | https://carlo9890.github.io/gnome-window-control/ |
| Meta.Window API (mutter) | https://gnome.pages.gitlab.gnome.org/mutter/meta/class.Window.html |
| GJS D-Bus (`Gio.DBusExportedObject`) | https://gjs.guide/guides/gio/dbus.html |
| GNOME Shell extension guide and porting notes | https://gjs.guide/extensions/ |
