// Top-panel button: icon, per-state counts and a quota mini-bar; its menu
// lists sessions grouped by profile with quota bars, live activity, a status
// timeline and actions.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {runAction} from './actions.js';
import {gtypeName, liveWindow, usageLevel} from './format.js';
import {StatusHistory} from './history.js';
import {Bar, DIM, GLYPH, ProfileHeaderItem, SessionItem} from './menuItems.js';

const STATUSES = ['busy', 'waiting', 'idle'];
const SPIN_INTERVAL_MS = 80;
const SPIN_STEP_DEG = 9;
const BLINK_INTERVAL_MS = 650;

export const ClaudeSessionsIndicator = GObject.registerClass({
    GTypeName: gtypeName('ClaudeSessionsIndicator'),
}, class ClaudeSessionsIndicator extends PanelMenu.Button {
    _init(extension, gicon, settings) {
        super._init(0.0, 'Claude Sessions');

        this._extension = extension;
        this._settings = settings;
        this._history = new StatusHistory();
        this._model = null;
        this._structure = null;
        this._headers = new Map(); // profile id -> ProfileHeaderItem
        this._rows = new Map(); // session key -> SessionItem
        this._spinId = 0;
        this._blinkId = 0;
        this._angle = 0;

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box claude-sessions-box'});
        this._icon = new St.Icon({gicon, style_class: 'system-status-icon'});
        this._icon.set_pivot_point(0.5, 0.5);
        this._icon.opacity = DIM;
        box.add_child(this._icon);

        this._counts = {};
        for (const status of STATUSES) {
            const label = new St.Label({
                style_class: `claude-count claude-${status}`,
                y_align: Clutter.ActorAlign.CENTER,
                visible: false,
            });
            if (status === 'idle')
                label.opacity = DIM;
            box.add_child(label);
            this._counts[status] = label;
        }

        this._quota = new St.BoxLayout({style_class: 'claude-panel-quota', visible: false});
        this._quotaBar = new Bar(22, 'claude-bar claude-panel-bar');
        this._quotaLabel = new St.Label({style_class: 'claude-panel-quota-label', y_align: Clutter.ActorAlign.CENTER});
        this._quota.add_child(this._quotaBar.actor);
        this._quota.add_child(this._quotaLabel);
        box.add_child(this._quota);

        this.add_child(box);

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._syncMenu(false);
        });
        this.connect('destroy', () => this._stopAnimations());
        this._syncMenu(true);
    }

    _opts() {
        const s = this._settings;
        return {
            showQuota: s.get_boolean('show-quota'),
            showActivity: s.get_boolean('show-activity'),
            showModelContext: s.get_boolean('show-model-context'),
            contextWindow: s.get_string('context-window'),
            showTimeline: s.get_boolean('show-timeline'),
            timelineMinutes: s.get_int('timeline-minutes'),
            clickAction: s.get_string('click-action'),
            showRowButtons: s.get_boolean('show-row-buttons'),
        };
    }

    /** @param {object} model from SessionScanner */
    update(model) {
        this._model = model;
        this._history.update(model, this._settings.get_int('timeline-minutes') * 60_000);
        const {counts} = model;

        for (const status of STATUSES) {
            const label = this._counts[status];
            label.text = `${GLYPH[status]} ${counts[status]}`;
            label.visible = counts[status] > 0;
        }
        this._icon.opacity = model.total > 0 ? 255 : DIM;
        this.accessible_name = model.total > 0
            ? `Claude sessions: ${counts.waiting} waiting for you, ${counts.busy} working, ${counts.idle} idle`
            : 'Claude sessions: none running';

        this._syncPanelQuota();
        this._syncVisibility();
        this._syncAnimations();
        if (this.menu.isOpen)
            this._syncMenu(false);
    }

    /** Re-apply all settings (called when any of them changes). */
    refreshSettings() {
        this._structure = null;
        if (this._model)
            this.update(this._model);
        else
            this._syncAnimations();
    }

    /** The 5-hour usage of the busiest account that has sessions (else the default one). */
    _syncPanelQuota() {
        const profiles = this._model?.profiles ?? [];
        const fiveHour = p => liveWindow(p.usage?.fiveHour);
        let candidates = profiles.filter(p => p.sessions.length > 0 && fiveHour(p));
        if (candidates.length === 0)
            candidates = profiles.filter(p => p.isDefault && fiveHour(p));
        const top = candidates.sort((a, b) => fiveHour(b).pct - fiveHour(a).pct)[0];

        this._quota.visible = Boolean(this._settings.get_boolean('panel-show-quota') && top);
        if (!this._quota.visible)
            return;
        const pct = fiveHour(top).pct;
        this._quotaBar.set(pct);
        this._quotaLabel.text = `${Math.round(pct)}%`;
        for (const l of ['low', 'mid', 'high'])
            this._quotaLabel.remove_style_class_name(`claude-level-text-${l}`);
        this._quotaLabel.add_style_class_name(`claude-level-text-${usageLevel(pct)}`);
    }

    _syncVisibility() {
        const hide = this._settings.get_boolean('hide-when-empty') && (this._model?.total ?? 0) === 0;
        if (hide && this.menu.isOpen)
            this.menu.close();
        this.visible = !hide;
    }

    // --- animations: spin the icon while busy, blink the waiting count

    _syncAnimations() {
        const enabled = this._settings.get_boolean('panel-animations') &&
            St.Settings.get().enable_animations && this.visible;
        const counts = this._model?.counts ?? {busy: 0, waiting: 0};
        const spin = enabled && counts.busy > 0;
        const blink = enabled && counts.waiting > 0;

        if (spin && !this._spinId) {
            this._spinId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SPIN_INTERVAL_MS, () => {
                this._angle = (this._angle + SPIN_STEP_DEG) % 360;
                this._icon.rotation_angle_z = this._angle;
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!spin && this._spinId) {
            GLib.source_remove(this._spinId);
            this._spinId = 0;
            this._angle = 0;
            this._icon.rotation_angle_z = 0;
        }

        if (blink && !this._blinkId) {
            this._blinkId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, BLINK_INTERVAL_MS, () => {
                const label = this._counts.waiting;
                label.opacity = label.opacity === 255 ? 70 : 255;
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!blink && this._blinkId) {
            GLib.source_remove(this._blinkId);
            this._blinkId = 0;
            this._counts.waiting.opacity = 255;
        }
    }

    _stopAnimations() {
        if (this._spinId)
            GLib.source_remove(this._spinId);
        if (this._blinkId)
            GLib.source_remove(this._blinkId);
        this._spinId = this._blinkId = 0;
    }

    // --- menu

    _syncMenu(force) {
        const opts = this._opts();
        const model = this._model;
        const active = model?.profiles.filter(p => p.sessions.length > 0) ?? [];
        // Accounts without sessions, once each: ~/.claude is often signed in
        // to the same account as one of the cswap profiles.
        const seen = new Set(active.map(p => p.email).filter(Boolean));
        const others = [];
        for (const p of opts.showQuota ? model?.profiles ?? [] : []) {
            const hasQuota = liveWindow(p.usage?.fiveHour) || liveWindow(p.usage?.sevenDay);
            if (p.sessions.length > 0 || !hasQuota || (p.email && seen.has(p.email)))
                continue;
            if (p.email)
                seen.add(p.email);
            others.push(p);
        }
        const structure = JSON.stringify([Boolean(model), opts, active.map(p => [p.id, p.sessions.map(s => s.key)]), others.map(p => p.id)]);

        if (force || structure !== this._structure) {
            this._structure = structure;
            this._rebuild(opts, active, others);
            return;
        }
        for (const p of [...active, ...others]) {
            this._headers.get(p.id)?.update(p, opts);
            for (const s of p.sessions)
                this._rows.get(s.key)?.update(s, opts);
        }
    }

    _rebuild(opts, active, others) {
        this.menu.removeAll();
        this._headers.clear();
        this._rows.clear();

        if (!this._model) {
            this.menu.addMenuItem(new PopupMenu.PopupMenuItem('Looking for sessions…', {reactive: false, can_focus: false}));
        } else if (active.length === 0) {
            this.menu.addMenuItem(new PopupMenu.PopupMenuItem('No Claude sessions running', {reactive: false, can_focus: false}));
        }

        active.forEach((profile, i) => {
            if (i > 0)
                this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this.menu.addMenuItem(this._header(profile, opts));
            for (const session of profile.sessions) {
                const row = new SessionItem({
                    history: this._history,
                    onAction: (action, s) => this._runAction(action, s),
                });
                row.update(session, opts);
                this._rows.set(session.key, row);
                this.menu.addMenuItem(row);
            }
        });

        if (others.length > 0) {
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            const sub = new PopupMenu.PopupSubMenuMenuItem(`Other accounts (${others.length})`);
            for (const profile of others)
                sub.menu.addMenuItem(this._header(profile, opts));
            this.menu.addMenuItem(sub);
        }

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        if (opts.showTimeline && active.length > 0) {
            const legend = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false, style_class: 'claude-legend'});
            legend.label.clutter_text.set_markup(
                `Timeline: last ${opts.timelineMinutes} min   ` +
                '<span foreground="#62a0ea">■</span> working  ' +
                '<span foreground="#ffa348">■</span> waiting  ' +
                '<span foreground="#8c8c8c">■</span> idle');
            legend.label.opacity = DIM;
            this.menu.addMenuItem(legend);
        }
        const settings = new PopupMenu.PopupMenuItem('Settings…');
        settings.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(settings);
    }

    _header(profile, opts) {
        const header = new ProfileHeaderItem();
        header.update(profile, opts);
        this._headers.set(profile.id, header);
        return header;
    }

    _runAction(action, session) {
        if (!session || action === 'none')
            return;
        this.menu.close();
        runAction(action, session);
    }
});
