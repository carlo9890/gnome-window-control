// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// enable() and disable(): start and stop the D-Bus service, the rules, the shortcuts and the
// top-bar icon, and follow the lock screen.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import { DBUS_OBJECT_PATH, WindowControlService } from './dbus-service.js';
import { WindowRules } from './rules.js';
import { WindowKeybindings } from './keybindings.js';
import { WindowControlIndicator } from './indicator.js';
import { WindowPlacer } from './window-helpers.js';
import { appliedMessage } from './rules-format.js';

const SHOW_INDICATOR_KEY = 'show-indicator';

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

export default class WindowControlExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._gicon = Gio.FileIcon.new(this.dir.resolve_relative_path('icons/window-control-symbolic.svg'));
        this._lastRun = null;
        // One placer for the D-Bus methods, the rules and the shortcuts, so
        // the newest request for a window wins whichever of them made it.
        this._placer = new WindowPlacer();
        this._service = new WindowControlService(this.metadata, this._placer);
        this._rules = new WindowRules(this._placer);
        this._service.isOverlay = win => this._rules.isOverlay(win);
        this._service.applyRules = (win, isUnshown) => this._rules.applyRules(win, isUnshown);
        this._service.whenRulesLoaded = callback => this._rules.whenLoaded(callback);
        this._service.rulesApplied = applied => this._recordRun(applied);
        this._rules.onLoad = () => this._indicator?.setFailedFiles(this._rules.failedFiles);
        this._service.export();
        console.log(`[${this.metadata.name}] D-Bus service registered at ${DBUS_OBJECT_PATH}`);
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
        this._indicator?.destroy();
        this._indicator = null;
        this._keybindings.disable();
        this._keybindings = null;
        this._keybindingsFailed = false;
        this._rules.disable();
        this._rules = null;
        this._service.unexport();
        this._service = null;
        this._placer.destroy();
        this._placer = null;
        this._settings = null;
        this._gicon = null;
        this._lastRun = null;
        console.log(`[${this.metadata.name}] D-Bus service unregistered`);
    }

    _syncSessionMode() {
        this._syncKeybindings();
        this._syncIndicator();
    }

    // An older version installed while this code runs compiles a schema
    // without show-indicator, and a read of a key the schema lacks throws,
    // which would fail enable() after the D-Bus export.
    _syncIndicator() {
        const show = !Main.sessionMode.isLocked &&
            this._settings.settings_schema.has_key(SHOW_INDICATOR_KEY) &&
            this._settings.get_boolean(SHOW_INDICATOR_KEY);
        if (show && !this._indicator) {
            this._indicator = new WindowControlIndicator(this, this._gicon, () => this._applyRulesAgain());
            this._indicator.setFailedFiles(this._rules.failedFiles);
            if (this._lastRun)
                this._indicator.setLastRun(this._lastRun);
        } else if (!show && this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }

    // Every run, from wctl and the preferences too, in the top-bar menu. The
    // time follows the clock format of the top bar.
    _recordRun(applied) {
        const twelveHour = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' })
            .get_string('clock-format') === '12h';
        const time = GLib.DateTime.new_now_local().format(twelveHour ? '%l:%M %p' : '%H:%M').trim();
        this._lastRun = `Last run ${time}: ${appliedMessage(applied)}`;
        this._indicator?.setLastRun(this._lastRun);
    }

    // The apply-rules shortcut and the top-bar menu also say what the run did
    // in an OSD, unless the screen locked while the run waited for a read.
    _applyRulesAgain() {
        this._service.applyRulesToAll(applied => {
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
