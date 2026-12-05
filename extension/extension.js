// Claude Sessions: shows running Claude Code sessions from every Claude
// profile (default ~/.claude, cswap profiles, any CLAUDE_CONFIG_DIR) in the
// GNOME top panel.

import Gio from 'gi://Gio';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ClaudeSessionsIndicator} from './indicator.js';
import {SessionNotifier} from './notifier.js';
import {SessionScanner} from './scanner.js';

// Settings that only change how the indicator looks.
const DISPLAY_KEYS = [
    'panel-animations', 'panel-show-quota', 'hide-when-empty', 'show-quota', 'show-activity',
    'show-model-context', 'context-window', 'show-timeline', 'timeline-minutes', 'click-action',
    'show-row-buttons',
];
const POSITION_KEYS = ['panel-box', 'panel-position-mode', 'panel-index'];
const SCANNER_KEYS = ['include-background', 'discover-config-dirs', 'extra-config-dirs', 'show-activity', 'show-model-context'];

export default class ClaudeSessionsExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        const gicon = Gio.FileIcon.new(this.dir.resolve_relative_path('icons/claude-sessions-symbolic.svg'));

        this._indicator = new ClaudeSessionsIndicator(this, gicon, this._settings);
        const {box, index} = this._position();
        Main.panel.addToStatusArea(this.uuid, this._indicator, index, box);

        this._notifier = new SessionNotifier({
            settings: this._settings,
            gicon,
            onActivate: () => this._indicator?.menu.open(),
        });

        this._scanner = new SessionScanner({
            onUpdate: model => {
                this._indicator.update(model);
                this._notifier.update(model);
            },
        });
        this._applyScannerSettings();

        this._settingsIds = [
            ...DISPLAY_KEYS.map(key => this._settings.connect(`changed::${key}`, () =>
                this._indicator.refreshSettings())),
            ...POSITION_KEYS.map(key => this._settings.connect(`changed::${key}`, () =>
                this._placeIndicator())),
            ...SCANNER_KEYS.map(key => this._settings.connect(`changed::${key}`, () => {
                this._applyScannerSettings();
                this._scanner.requestScan();
            })),
        ];

        this._scanner.start();
    }

    _applyScannerSettings() {
        const s = this._settings;
        this._scanner.includeBackground = s.get_boolean('include-background');
        this._scanner.discoverConfigDirs = s.get_boolean('discover-config-dirs');
        this._scanner.extraConfigDirs = s.get_strv('extra-config-dirs');
        this._scanner.readActivity = s.get_boolean('show-activity') || s.get_boolean('show-model-context');
    }

    /** Target panel box and index from the position settings. */
    _position(excluding = null) {
        const box = this._settings.get_string('panel-box');
        const boxActor = {left: Main.panel._leftBox, center: Main.panel._centerBox, right: Main.panel._rightBox}[box] ??
            Main.panel._rightBox;
        const n = boxActor.get_children().filter(c => c !== excluding).length;
        const index = {
            first: 0,
            center: Math.floor(n / 2),
            last: n,
            index: Math.min(this._settings.get_int('panel-index'), n),
        }[this._settings.get_string('panel-position-mode')] ?? 0;
        return {box, boxActor, index};
    }

    /** Move the indicator when the position settings change. */
    _placeIndicator() {
        const container = this._indicator?.container;
        if (!container)
            return;
        const {boxActor, index} = this._position(container);
        container.get_parent()?.remove_child(container);
        boxActor.insert_child_at_index(container, index);
    }

    disable() {
        for (const id of this._settingsIds ?? [])
            this._settings.disconnect(id);
        this._settingsIds = null;

        this._scanner?.destroy();
        this._scanner = null;
        this._notifier?.destroy();
        this._notifier = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }
}
