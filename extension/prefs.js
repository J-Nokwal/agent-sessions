import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class ClaudeSessionsPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        this._handlers = [];
        window.connect('close-request', () => {
            for (const id of this._handlers)
                settings.disconnect(id);
            this._handlers = [];
            return false;
        });
        window.set_default_size(640, 720);

        window.add(this._panelPage(settings));
        window.add(this._menuPage(settings));
        window.add(this._notificationsPage(settings));
        window.add(this._profilesPage(settings));
    }

    // --- pages

    _panelPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Panel', icon_name: 'video-display-symbolic'});

        const position = new Adw.PreferencesGroup({
            title: 'Position',
            description: 'Where the indicator sits in the top panel.',
        });
        position.add(this._combo(settings, 'panel-box', 'Panel area', null,
            [['left', 'Left'], ['center', 'Center'], ['right', 'Right']]));
        position.add(this._combo(settings, 'panel-position-mode', 'Position in area', null,
            [['first', 'First (start)'], ['center', 'Center'], ['last', 'Last (end)'], ['index', 'Manual index']]));
        const index = this._spin(settings, 'panel-index', 'Manual index', '0 is the first slot of the area', 0, 30);
        const syncIndex = () => {
            index.sensitive = settings.get_string('panel-position-mode') === 'index';
        };
        this._handlers.push(settings.connect('changed::panel-position-mode', syncIndex));
        syncIndex();
        position.add(index);
        page.add(position);

        const look = new Adw.PreferencesGroup({title: 'Indicator'});
        look.add(this._switch(settings, 'panel-animations', 'Animations',
            'Spin the icon while a session works; blink the count while one needs you'));
        look.add(this._switch(settings, 'panel-show-quota', 'Quota in the panel',
            'Small 5-hour usage bar for the busiest account with running sessions'));
        look.add(this._switch(settings, 'hide-when-empty', 'Hide when nothing is running',
            'Remove the indicator while no Claude session is running'));
        page.add(look);
        return page;
    }

    _menuPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Menu', icon_name: 'view-list-symbolic'});

        const accounts = new Adw.PreferencesGroup({title: 'Accounts'});
        accounts.add(this._switch(settings, 'show-quota', 'Quota bars',
            '5-hour and 7-day usage with reset countdowns, per account'));
        page.add(accounts);

        const sessions = new Adw.PreferencesGroup({title: 'Sessions'});
        sessions.add(this._switch(settings, 'show-activity', 'Live activity',
            'What each session is doing now, or your last prompt (read from its transcript)'));
        sessions.add(this._switch(settings, 'show-model-context', 'Model and context',
            'Model name and how many tokens the context holds'));
        sessions.add(this._combo(settings, 'context-window', 'Context window',
            'Auto shows the token count only; pick a size to also draw a fill bar',
            [['auto', 'Auto (count only)'], ['200k', '200k tokens'], ['1m', '1M tokens']]));
        sessions.add(this._switch(settings, 'show-timeline', 'Status timeline',
            'A strip per session with its working, waiting and idle periods'));
        sessions.add(this._spin(settings, 'timeline-minutes', 'Timeline length', 'Minutes of history to show', 10, 480, 10));
        page.add(sessions);

        const actions = new Adw.PreferencesGroup({title: 'Actions'});
        actions.add(this._combo(settings, 'click-action', 'Clicking a session',
            'Resume commands start a second Claude on the same conversation if it is still running',
            [['focus', 'Focus its window'], ['folder', 'Open its folder'], ['copy-resume', 'Copy resume command'], ['none', 'Do nothing']]));
        actions.add(this._switch(settings, 'show-row-buttons', 'Action buttons',
            'Folder and copy-resume buttons on each session'));
        page.add(actions);
        return page;
    }

    _notificationsPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Alerts', icon_name: 'preferences-system-notifications-symbolic'});
        const group = new Adw.PreferencesGroup({
            title: 'Notifications',
            description: 'Get a desktop notification when a session changes state.',
        });
        group.add(this._switch(settings, 'notify-waiting', 'When a session needs you',
            'A permission prompt or a question is waiting for an answer'));
        group.add(this._switch(settings, 'notify-finished', 'When a session finishes',
            'A working session goes idle and stays idle for two seconds'));
        page.add(group);
        return page;
    }

    _profilesPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Profiles', icon_name: 'system-users-symbolic'});

        const cswap = GLib.file_test(GLib.build_filenamev([GLib.get_user_data_dir(), 'claude-swap']), GLib.FileTest.IS_DIR);
        const sources = new Adw.PreferencesGroup({
            title: 'Where sessions are found',
            description: cswap
                ? 'cswap detected: its profiles, account numbers, aliases and quota cache are used.'
                : 'cswap is not installed: the default ~/.claude profile, running sessions and the folders below are used.',
        });
        sources.add(this._switch(settings, 'discover-config-dirs', 'Find profiles from running sessions',
            'Watch any CLAUDE_CONFIG_DIR used by a running Claude process'));
        sources.add(this._switch(settings, 'include-background', 'Include background sessions',
            'Also list background, daemon and SDK sessions'));
        page.add(sources);

        const extra = new Adw.PreferencesGroup({
            title: 'Extra config directories',
            description: 'Additional CLAUDE_CONFIG_DIR folders to always watch.',
        });
        const rows = [];
        const entry = new Adw.EntryRow({title: 'Add a directory (e.g. ~/.claude-work)', show_apply_button: true});
        entry.connect('apply', () => {
            const dir = entry.text.trim();
            const dirs = settings.get_strv('extra-config-dirs');
            if (dir && !dirs.includes(dir))
                settings.set_strv('extra-config-dirs', [...dirs, dir]);
            entry.text = '';
        });
        const render = () => {
            for (const row of rows.splice(0))
                extra.remove(row);
            for (const dir of settings.get_strv('extra-config-dirs')) {
                const row = new Adw.ActionRow({title: dir});
                const remove = new Gtk.Button({
                    icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER,
                    css_classes: ['flat'], tooltip_text: 'Remove',
                });
                remove.connect('clicked', () =>
                    settings.set_strv('extra-config-dirs', settings.get_strv('extra-config-dirs').filter(d => d !== dir)));
                row.add_suffix(remove);
                extra.add(row);
                rows.push(row);
            }
        };
        extra.add(entry);
        this._handlers.push(settings.connect('changed::extra-config-dirs', render));
        render();
        page.add(extra);
        return page;
    }

    // --- row helpers

    _switch(settings, key, title, subtitle) {
        const row = new Adw.SwitchRow({title, subtitle});
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    /** A combo row for a string key with <choices>; synced both ways by hand. */
    _combo(settings, key, title, subtitle, options) {
        const row = new Adw.ComboRow({title, model: Gtk.StringList.new(options.map(([, label]) => label))});
        if (subtitle)
            row.subtitle = subtitle;
        const sync = () => {
            const i = options.findIndex(([value]) => value === settings.get_string(key));
            if (i >= 0 && row.selected !== i)
                row.selected = i;
        };
        sync();
        row.connect('notify::selected', () => {
            const value = options[row.selected]?.[0];
            if (value && settings.get_string(key) !== value)
                settings.set_string(key, value);
        });
        this._handlers.push(settings.connect(`changed::${key}`, sync));
        return row;
    }

    /** A spin row for an integer key; synced both ways by hand. */
    _spin(settings, key, title, subtitle, min, max, step = 1) {
        const row = Adw.SpinRow.new_with_range(min, max, step);
        row.title = title;
        if (subtitle)
            row.subtitle = subtitle;
        row.value = settings.get_int(key);
        row.connect('notify::value', () => {
            const value = Math.round(row.value);
            if (settings.get_int(key) !== value)
                settings.set_int(key, value);
        });
        this._handlers.push(settings.connect(`changed::${key}`, () => {
            if (Math.round(row.value) !== settings.get_int(key))
                row.value = settings.get_int(key);
        }));
        return row;
    }
}
