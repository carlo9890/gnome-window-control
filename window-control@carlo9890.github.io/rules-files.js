// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// Reading and watching the rules files: rules.json, then the drop-ins in rules.d.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { dropInNames } from './rules-format.js';
import { SourceSet } from './source-set.js';

export const CONFIG_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'gnome-window-control']);
export const RULES_FILE = 'rules.json';
export const DROPIN_DIR = 'rules.d';
const DROPIN_PATH = GLib.build_filenamev([CONFIG_DIR, DROPIN_DIR]);

// One save raises several events; `changed` runs once they stop.
const CHANGE_DEBOUNCE_MS = 100;

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'query_info_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'close_async');

// [{label, text}] of every rules file there is: rules.json, then the drop-ins
// in name order. The text is null for a file, or a rules.d, that cannot be
// read.
export async function readRuleFiles(cancellable) {
    const files = [];
    const main = await readFile(RULES_FILE, cancellable);
    if (main !== undefined)
        files.push({ label: RULES_FILE, text: main });
    const names = await listDropIns(cancellable);
    if (names === null)
        files.push({ label: DROPIN_DIR, text: null });
    for (const name of names ?? []) {
        const label = `${DROPIN_DIR}/${name}`;
        const text = await readFile(label, cancellable);
        if (text !== undefined)
            files.push({ label, text });
    }
    return files;
}

// One directory monitor and its 'changed' handler. start() stops an earlier
// watch first, and stop() does nothing when nothing is watched.
class DirectoryWatch {
    constructor() {
        this._monitor = null;
        this._handlerId = 0;
    }

    // Throws what monitor_directory() throws, and then watches nothing.
    start(dir, changed) {
        this.stop();
        this._monitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
        this._handlerId = this._monitor.connect('changed', (_monitor, file) => changed(file));
    }

    stop() {
        if (!this._monitor)
            return;
        this._monitor.disconnect(this._handlerId);
        this._monitor.cancel();
        this._monitor = null;
        this._handlerId = 0;
    }
}

// Runs `changed` after each change of the rules files, and `failed` with a
// message for a folder that cannot be made or watched. The other folder is
// still watched then.
export class RuleFilesWatch {
    constructor(changed, failed) {
        this._changed = changed;
        this._failed = failed;
        this._fileWatch = new DirectoryWatch();
        this._dropInWatch = new DirectoryWatch();
        this._sources = new SourceSet();
        this._changeId = 0;
    }

    start() {
        const dir = Gio.File.new_for_path(CONFIG_DIR);
        try {
            dir.make_directory_with_parents(null);
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                this._failed(`Cannot create ${CONFIG_DIR}: ${e.message}`);
        }
        // The directory rather than the file: a file monitor misses an editor
        // that saves by writing a new file and renaming it over the old one.
        // Compared as files, not by name: get_basename() throws for a name
        // that is not UTF-8.
        const rulesFile = dir.get_child(RULES_FILE);
        const dropInDir = dir.get_child(DROPIN_DIR);
        try {
            this._fileWatch.start(dir, file => {
                // A rules.d created, deleted or replaced after start() is
                // another folder, so its monitor is made again. GLib keeps
                // this monitor on the path of the watched folder: it reports
                // a deleted folder and a new one there as events of the
                // folder, and none for the files the new one holds.
                if (file.equal(dropInDir) || file.equal(dir)) {
                    this._watchDropIns();
                    this._scheduleChange();
                } else if (file.equal(rulesFile)) {
                    this._scheduleChange();
                }
            });
        } catch (e) {
            this._failed(`Cannot watch ${CONFIG_DIR}: ${e.message}`);
        }
        this._watchDropIns();
    }

    stop() {
        this._sources.clear();
        this._changeId = 0;
        this._fileWatch.stop();
        this._dropInWatch.stop();
    }

    // Whether a file has changed and `changed` has not run yet.
    get isChangeDue() {
        return this._changeId !== 0;
    }

    // No rules.d means no monitor: the CONFIG_DIR monitor sees it created.
    // monitor_directory() does not fail for a missing path, hence the check.
    // The check is synchronous because monitor_directory() is: Gio has no
    // asynchronous form of it, and it looks the same path up.
    _watchDropIns() {
        this._dropInWatch.stop();
        const dir = Gio.File.new_for_path(DROPIN_PATH);
        if (dir.query_file_type(Gio.FileQueryInfoFlags.NONE, null) !== Gio.FileType.DIRECTORY)
            return;
        try {
            this._dropInWatch.start(dir, () => this._scheduleChange());
        } catch (e) {
            this._failed(`Cannot watch ${DROPIN_PATH}: ${e.message}`);
        }
    }

    _scheduleChange() {
        this._sources.remove(this._changeId);
        this._changeId = this._sources.addTimeout(CHANGE_DEBOUNCE_MS, () => {
            this._changeId = 0;
            this._changed();
        });
    }
}

// Throws for a type that is no regular file. Gio reports a link that it cannot
// follow as a link: the open then gives the cause, which is "not found" for a
// link without a target.
export function refuseUnlessRegular(type) {
    if (type !== Gio.FileType.REGULAR && type !== Gio.FileType.SYMBOLIC_LINK)
        throw new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_REGULAR_FILE, 'not a regular file');
}

// The text of a rules file's bytes. A file that is not UTF-8 still loads, with
// U+FFFD for each invalid sequence; wctl reads the same bytes the same way
// (tests/vectors/rules-spec.json "decoding").
export function decode(bytes) {
    return new TextDecoder().decode(bytes);
}

// The text of a file under CONFIG_DIR, undefined when there is none, and null
// when it cannot be read. Only a regular file is opened: the read of a FIFO never finishes, and the
// load would wait for it.
async function readFile(label, cancellable) {
    try {
        const file = Gio.File.new_for_path(GLib.build_filenamev([CONFIG_DIR, label]));
        const info = await file.query_info_async('standard::type', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, cancellable);
        refuseUnlessRegular(info.get_file_type());
        const [bytes] = await file.load_contents_async(cancellable);
        return decode(bytes);
    } catch (e) {
        // A drop-in deleted since the listing is simply gone. A cancelled
        // read is thrown away by the caller.
        if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
            if (label === RULES_FILE)
                console.debug(`[Window Control] no ${RULES_FILE}`);
            return undefined;
        }
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            console.error(`[Window Control] ${label}: cannot read: ${e.message}; the rules of that file are off`);
        return null;
    }
}

// The names of the regular files among `infos`. get_name() throws for a name
// that is not UTF-8; such a name is no drop-in name, so the entry is skipped
// like any other, and the rest of the folder still loads.
export function regularFileNames(infos) {
    const names = [];
    for (const info of infos) {
        if (info.get_file_type() !== Gio.FileType.REGULAR)
            continue;
        try {
            names.push(info.get_name());
        } catch {
            continue;
        }
    }
    return names;
}

// The drop-in names in rules.d, sorted; none for no rules.d, and null when it
// cannot be listed. The type is the one of a link's target, so a FIFO behind a
// link is skipped too.
async function listDropIns(cancellable) {
    try {
        const dir = Gio.File.new_for_path(DROPIN_PATH);
        const enumerator = await dir.enumerate_children_async('standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable);
        const names = [];
        try {
            for (;;) {
                const infos = await enumerator.next_files_async(32, GLib.PRIORITY_DEFAULT, cancellable);
                if (infos.length === 0)
                    break;
                names.push(...regularFileNames(infos));
            }
        } finally {
            // Not with the load's cancellable: a cancelled load must still
            // release the folder.
            await enumerator.close_async(GLib.PRIORITY_DEFAULT, null);
        }
        return dropInNames(names);
    } catch (e) {
        if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
            console.debug(`[Window Control] no ${DROPIN_DIR}`);
            return [];
        }
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            console.error(`[Window Control] ${DROPIN_DIR}: cannot list: ${e.message}; its rules are off`);
        return null;
    }
}
