// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// enable() and disable(): start and stop the D-Bus service, the rules, the shortcuts and the
// top-bar icon, and follow the lock screen.

import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import { DBUS_OBJECT_PATH, WindowControlService } from './dbus-service.js';
import { WindowRules } from './rules.js';
import { WindowKeybindings, tileable } from './keybindings.js';
import { WindowControlIndicator } from './indicator.js';
import { ShownWindows } from './shown-windows.js';
import { WindowPlacer } from './window-placer.js';
import { appliedMessage, windowRuleText } from './rules-format.js';

const SHOW_INDICATOR_KEY = 'show-indicator';
const PLACE_NEW_WINDOWS_KEY = 'place-new-windows';
const PENDING_RULE_KEY = 'pending-rule';
// The WM class of the preferences window, the same for every extension.
const PREFERENCES_WM_CLASS = 'org.gnome.Shell.Extensions';

// On the monitor of the pointer. GNOME 49 renamed show(monitorIndex, ...) to
// showOne() and gave show() other arguments.
function showOsd(gicon, label) {
    const osd = Main.osdWindowManager;
    const monitor = global.display.get_current_monitor();
    if (osd.showOne)
        osd.showOne(monitor, gicon, label);
    else
        osd.show(monitor, gicon, label);
}

// The window the top-bar menu acts on: the focused one, else the most recently
// used one on the active workspace. A menu opened from another top-bar menu
// or by keyboard finds no focused window, because that menu holds the input.
function targetWindow() {
    return global.display.focus_window ?? global.display.get_tab_list(Meta.TabList.NORMAL,
        global.workspace_manager.get_active_workspace())[0] ?? null;
}

// The top-bar menu acts on the window that was the target when it opened,
// which may have closed since.
function isOpen(win) {
    return win !== null && global.display.list_all_windows().includes(win);
}

export default class WindowControlExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._gicon = Gio.FileIcon.new(this.dir.resolve_relative_path('icons/window-control-symbolic.svg'));
        // One placer for the D-Bus methods, the rules and the shortcuts, so
        // the newest position and the newest size asked of a window win
        // whichever of them asked.
        this._placer = new WindowPlacer();
        this._shownWindows = new ShownWindows();
        this._rules = new WindowRules(this._placer, this._shownWindows);
        this._rules.onLoad = () => this._indicator?.setFailedFiles(this._rules.failedFiles);
        this._service = new WindowControlService(this.metadata, this._placer, this._shownWindows, this._rules);
        // The first step that can throw, before anything that disable() would undo.
        this._service.export();
        this._shownWindows.enable();
        console.log(`[${this.metadata.name}] D-Bus service registered at ${DBUS_OBJECT_PATH}`);
        this._syncPlaceNewWindows();
        this._placeSettingId = this._settings.connect(`changed::${PLACE_NEW_WINDOWS_KEY}`,
            () => this._syncPlaceNewWindows());
        this._rules.enable();
        this._keybindings = new WindowKeybindings(this._placer, () => this._applyRulesAgain());
        this._keybindingsFailed = false;
        this._indicator = null;
        this._indicatorSettingId = this._settings.connect(`changed::${SHOW_INDICATOR_KEY}`,
            () => this._syncIndicator());
        // The shell keeps the extension enabled when the screen locks and
        // calls enable() during a lock too, so the shortcuts and the top-bar
        // icon follow the mode.
        this._sessionModeId = Main.sessionMode.connect('updated', () => this._syncSessionMode());
        this._syncSessionMode();
    }

    disable() {
        // The unlock-dialog session mode keeps the D-Bus service and the rules
        // up while the screen is locked: a window that opens then still gets
        // its rules.json placement, and scripts that drive windows keep
        // working. The keyboard shortcuts and the top-bar icon act on the
        // desktop, so they are removed in that mode (_syncSessionMode) and the
        // lock screen takes no input from this extension.
        Main.sessionMode.disconnect(this._sessionModeId);
        this._sessionModeId = 0;
        this._settings.disconnect(this._indicatorSettingId);
        this._indicatorSettingId = 0;
        this._settings.disconnect(this._placeSettingId);
        this._placeSettingId = 0;
        this._indicator?.destroy();
        this._indicator = null;
        this._keybindings.disable();
        this._keybindings = null;
        this._keybindingsFailed = false;
        this._rules.disable();
        this._rules = null;
        this._service.unexport();
        this._service = null;
        this._shownWindows.disable();
        this._shownWindows = null;
        this._placer.destroy();
        this._placer = null;
        this._settings = null;
        this._gicon = null;
        console.log(`[${this.metadata.name}] D-Bus service unregistered`);
    }

    // GNOME Shell shows one preferences window at a time, for all extensions,
    // and refuses a second one with an error that no caller can catch. So the
    // open one is brought to the front, whichever extension it is for.
    openPreferences() {
        const open = global.display.list_all_windows().find(win => win.get_wm_class() === PREFERENCES_WM_CLASS);
        if (open)
            Main.activateWindow(open);
        else
            super.openPreferences();
    }

    _syncSessionMode() {
        this._syncKeybindings();
        this._syncIndicator();
    }

    // An older version installed while this code runs compiles a schema
    // without the newer keys, and a read of a key the schema lacks throws,
    // which would fail enable() after the D-Bus export.
    _readBoolean(key, fallback) {
        return this._settings.settings_schema.has_key(key) ? this._settings.get_boolean(key) : fallback;
    }

    _syncPlaceNewWindows() {
        this._rules.setPlaceNewWindows(this._readBoolean(PLACE_NEW_WINDOWS_KEY, true));
    }

    _syncIndicator() {
        const show = !Main.sessionMode.isLocked && this._readBoolean(SHOW_INDICATOR_KEY, false);
        if (show && !this._indicator) {
            this._indicator = new WindowControlIndicator(this, this._gicon, this._settings, {
                applyRules: () => this._applyRulesAgain(),
                targetWindow: () => targetWindow(),
                shortcutsServed: () => this._keybindings.registered,
                addRule: win => this._addRule(win),
                canAddRule: win => this._ruleFor(win) !== null,
                tile: (key, win) => {
                    if (isOpen(win))
                        this._keybindings.tileWindow(key, win);
                },
                canTile: win => tileable(win, this._placer),
            });
            this._indicator.setFailedFiles(this._rules.failedFiles);
        } else if (!show && this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }

    // A rule that puts `win` where it is now, or null when no rule can match
    // it (a rule matches a NORMAL window by its WM class) or `win` is
    // fullscreen: a place rule cannot make a window fullscreen.
    _ruleFor(win) {
        const wmClass = win?.get_wm_class();
        if (!wmClass || win.get_window_type() !== Meta.WindowType.NORMAL || this._placer.isFullscreen(win) ||
            !this._settings.settings_schema.has_key(PENDING_RULE_KEY))
            return null;
        return windowRuleText(wmClass, win.get_frame_rect());
    }

    // The preferences window adds the rule to its rules.json editor, unsaved.
    _addRule(win) {
        const rule = isOpen(win) ? this._ruleFor(win) : null;
        if (rule === null)
            return;
        this._settings.set_string(PENDING_RULE_KEY, rule);
        this.openPreferences();
    }

    // The apply-rules shortcut and the top-bar menu say what the run did in
    // an OSD, unless the screen locked while the run waited for a read.
    _applyRulesAgain() {
        this._rules.whenLoaded(loaded => {
            if (!loaded)
                return;
            const applied = this._rules.applyRules(null);
            if (Main.sessionMode.isLocked)
                return;
            const message = appliedMessage(applied);
            const failed = this._rules.failedFiles.length;
            showOsd(this._gicon, failed === 0 ? message
                : `${message}; ${failed === 1 ? '1 rules file is' : `${failed} rules files are`} off`);
        });
    }

    // A registration that failed is not tried again before the next enable(),
    // and the capability reports that failure, not the lock.
    _syncKeybindings() {
        if (Main.sessionMode.isLocked) {
            this._keybindings.disable();
        } else if (!this._keybindings.registered && !this._keybindingsFailed) {
            this._keybindings.enable(this._settings);
            this._keybindingsFailed = !this._keybindings.registered;
        }
        this._service.keybindingsServed = !this._keybindingsFailed;
    }
}
