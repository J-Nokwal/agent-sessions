// Menu rows: a profile header with quota bars, and a session row with its
// activity, model/context, timeline strip and action buttons. Rows are built
// once and then updated in place, so the open menu never flickers.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    describeActivity, formatAge, formatCountdown, formatTokens, gtypeName, liveWindow, shortenPath, usageLevel,
} from './format.js';

export const GLYPH = {busy: '●', waiting: '⚠', idle: '○'};
export const DIM = 150; // actor opacity for secondary text

const ENTRYPOINT_TAGS = {
    'claude-vscode': 'VS Code',
    'claude-desktop': 'Desktop',
    'sdk-cli': 'SDK',
    'sdk-ts': 'SDK',
    'sdk-py': 'SDK',
    'mcp': 'MCP',
};
const CONTEXT_WINDOWS = {'200k': 200_000, '1m': 1_000_000};
const STALE_USAGE_MS = 15 * 60_000;
const TIMELINE_RGBA = {
    busy: [0.38, 0.63, 0.92, 1],
    waiting: [1, 0.64, 0.28, 1],
    idle: [0.55, 0.55, 0.55, 0.55],
};

function tagFor(session) {
    const tags = [];
    if (session.entrypoint && session.entrypoint !== 'cli')
        tags.push(ENTRYPOINT_TAGS[session.entrypoint] ?? session.entrypoint);
    if (session.kind !== 'interactive')
        tags.push(session.kind);
    return tags.join(' · ');
}

/** A small horizontal bar; `set(pct)` fills it and picks a severity colour. */
export class Bar {
    constructor(widthPx, styleClass = 'agent-bar') {
        this._width = widthPx;
        this.actor = new St.Widget({
            style_class: styleClass,
            style: `width: ${widthPx}px;`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._fill = new St.Widget({style_class: 'agent-bar-fill'});
        this.actor.add_child(this._fill);
    }

    set(pct, level = usageLevel(pct)) {
        const clamped = Math.max(0, Math.min(100, pct));
        this._fill.style = `width: ${Math.round(this._width * clamped / 100)}px;`;
        for (const l of ['low', 'mid', 'high', 'accent'])
            this._fill.remove_style_class_name(`agent-level-${l}`);
        this._fill.add_style_class_name(`agent-level-${level}`);
    }
}

/** "5h [bar] 43% · 3h 12m" */
class QuotaMeter {
    constructor(name) {
        this.actor = new St.BoxLayout({style_class: 'agent-quota-meter'});
        this.actor.add_child(new St.Label({text: name, style_class: 'agent-quota-name', y_align: Clutter.ActorAlign.CENTER}));
        this._bar = new Bar(70);
        this.actor.add_child(this._bar.actor);
        this._pct = new St.Label({style_class: 'agent-quota-pct', y_align: Clutter.ActorAlign.CENTER});
        this.actor.add_child(this._pct);
        this._reset = new St.Label({style_class: 'agent-quota-reset', y_align: Clutter.ActorAlign.CENTER});
        this._reset.opacity = DIM;
        this.actor.add_child(this._reset);
    }

    update(win, now) {
        this.actor.visible = Boolean(win);
        if (!win)
            return;
        this._bar.set(win.pct);
        this._pct.text = `${Math.round(win.pct)}%`;
        this._reset.text = win.resetsAt && win.resetsAt > now ? `↻ ${formatCountdown(win.resetsAt - now)}` : '';
    }

    destroy() {
        this._pct.destroy();
        this._reset.destroy();
        this.actor.destroy();
        this.actor = null;
        this._bar = null;
        this._pct = null;
        this._reset = null;
    }
}

export const ProfileHeaderItem = GObject.registerClass({
    GTypeName: gtypeName('AgentProfileHeaderItem'),
}, class ProfileHeaderItem extends PopupMenu.PopupBaseMenuItem {
    _init() {
        super._init({reactive: false, can_focus: false, style_class: 'agent-profile-header'});
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agent-profile-box'});

        const titleRow = new St.BoxLayout({style_class: 'agent-profile-title-row'});
        this._title = new St.Label({style_class: 'agent-profile-title', x_expand: true});
        this._count = new St.Label({style_class: 'agent-profile-count', y_align: Clutter.ActorAlign.CENTER});
        this._count.opacity = DIM;
        titleRow.add_child(this._title);
        titleRow.add_child(this._count);
        box.add_child(titleRow);

        this._quotaRow = new St.BoxLayout({style_class: 'agent-quota-row'});
        this._five = new QuotaMeter('5h');
        this._seven = new QuotaMeter('7d');
        this._stale = new St.Label({style_class: 'agent-quota-reset', y_align: Clutter.ActorAlign.CENTER});
        this._stale.opacity = DIM;
        this._quotaRow.add_child(this._five.actor);
        this._quotaRow.add_child(this._seven.actor);
        this._quotaRow.add_child(this._stale);
        box.add_child(this._quotaRow);

        this.add_child(box);

        // The meters' actors are our children; the meters are plain objects,
        // so release them explicitly while those children still exist.
        this.connect('destroy', () => {
            this._five.destroy();
            this._seven.destroy();
            this._five = null;
            this._seven = null;
        });
    }

    update(profile, opts) {
        const now = Date.now();
        this._title.text = profile.label;
        const n = profile.sessions.length;
        this._count.text = `${n} session${n === 1 ? '' : 's'}`;

        const usage = opts.showQuota ? profile.usage : null;
        const five = liveWindow(usage?.fiveHour, now);
        const seven = liveWindow(usage?.sevenDay, now);
        this._quotaRow.visible = Boolean(five || seven);
        if (!this._quotaRow.visible)
            return;
        this._five.update(five, now);
        this._seven.update(seven, now);
        const age = now - usage.fetchedAt;
        this._stale.text = age > STALE_USAGE_MS ? `as of ${formatAge(age)} ago` : '';
    }
});

export const SessionItem = GObject.registerClass({
    GTypeName: gtypeName('AgentSessionItem'),
}, class SessionItem extends PopupMenu.PopupBaseMenuItem {
    /**
     * @param {object} params
     * @param {(action: string, session: object) => void} params.onAction
     * @param {object} params.history StatusHistory
     */
    _init({onAction, history}) {
        // The item itself is inert; its main area and buttons are separate
        // siblings, so a click on a button never also triggers the row.
        super._init({reactive: false, can_focus: false, style_class: 'agent-row'});
        this._onAction = onAction;
        this._history = history;
        this._session = null;
        this._opts = null;

        this._main = new St.Button({style_class: 'agent-row-main', x_expand: true, can_focus: true});
        this._main.connect('clicked', () => this._onAction(this._opts.clickAction, this._session));

        const content = new St.BoxLayout({x_expand: true, style_class: 'agent-row-content'});
        this._glyph = new St.Label({style_class: 'agent-row-glyph', y_align: Clutter.ActorAlign.START});
        content.add_child(this._glyph);

        const text = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agent-row-text'});
        const titleRow = new St.BoxLayout({style_class: 'agent-row-title-row'});
        this._name = new St.Label({style_class: 'agent-row-title'});
        this._tag = new St.Label({style_class: 'agent-row-tag', y_align: Clutter.ActorAlign.CENTER});
        this._age = new St.Label({style_class: 'agent-row-age', x_expand: true, x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.CENTER});
        this._age.opacity = DIM;
        titleRow.add_child(this._name);
        titleRow.add_child(this._tag);
        titleRow.add_child(this._age);
        text.add_child(titleRow);

        this._activity = new St.Label({style_class: 'agent-row-sub'});
        text.add_child(this._activity);

        const metaRow = new St.BoxLayout({style_class: 'agent-row-meta'});
        this._meta = new St.Label({style_class: 'agent-row-sub', y_align: Clutter.ActorAlign.CENTER});
        this._meta.opacity = DIM;
        this._contextBar = new Bar(60, 'agent-bar agent-bar-thin');
        metaRow.add_child(this._meta);
        metaRow.add_child(this._contextBar.actor);
        text.add_child(metaRow);

        this._timeline = new St.DrawingArea({style_class: 'agent-timeline', x_expand: true});
        this._timeline.connect('repaint', area => this._paintTimeline(area));
        text.add_child(this._timeline);

        content.add_child(text);
        this._main.set_child(content);
        this.add_child(this._main);

        this._buttons = new St.BoxLayout({style_class: 'agent-row-buttons', y_align: Clutter.ActorAlign.CENTER});
        this._buttons.add_child(this._button('folder-open-symbolic', 'Open folder', 'folder'));
        this._buttons.add_child(this._button('edit-copy-symbolic', 'Copy resume command', 'copy-resume'));
        this.add_child(this._buttons);
    }

    _button(iconName, accessibleName, action) {
        const button = new St.Button({
            style_class: 'agent-row-button',
            accessible_name: accessibleName,
            can_focus: true,
            child: new St.Icon({icon_name: iconName, style_class: 'popup-menu-icon'}),
        });
        button.connect('clicked', () => this._onAction(action, this._session));
        return button;
    }

    get session() {
        return this._session;
    }

    update(session, opts) {
        this._session = session;
        this._opts = opts;
        const a = session.activity;

        this._glyph.text = GLYPH[session.status];
        for (const s of ['busy', 'waiting', 'idle'])
            this._glyph.remove_style_class_name(`agent-${s}`);
        this._glyph.add_style_class_name(`agent-${session.status}`);
        this._glyph.opacity = session.status === 'idle' ? DIM : 255;

        this._name.text = session.name;
        const tag = tagFor(session);
        this._tag.text = tag;
        this._tag.visible = Boolean(tag);

        this._activity.visible = opts.showActivity || session.status === 'waiting';
        this._activity.text = opts.showActivity ? describeActivity(session) : describeActivity({...session, activity: null});
        if (session.status === 'waiting')
            this._activity.add_style_class_name('agent-waiting');
        else
            this._activity.remove_style_class_name('agent-waiting');

        const metaParts = [shortenPath(session.cwd)];
        const tokens = a?.contextTokens;
        if (opts.showModelContext && a?.modelLabel)
            metaParts.push(a.modelLabel);
        if (opts.showModelContext && typeof tokens === 'number')
            metaParts.push(`${formatTokens(tokens)} context`);
        this._meta.text = metaParts.filter(Boolean).join(' · ');

        const window = CONTEXT_WINDOWS[opts.contextWindow];
        const showBar = opts.showModelContext && window && typeof tokens === 'number';
        this._contextBar.actor.visible = Boolean(showBar);
        if (showBar) {
            const pct = 100 * tokens / window;
            this._contextBar.set(pct, usageLevel(pct));
        }

        this._timeline.visible = opts.showTimeline;
        this._timelineMs = opts.timelineMinutes * 60_000;
        if (opts.showTimeline)
            this._timeline.queue_repaint();

        this._main.reactive = opts.clickAction !== 'none';
        this._main.can_focus = this._main.reactive;
        this._buttons.visible = opts.showRowButtons;
        this.refreshAge();
    }

    refreshAge() {
        const ts = this._session?.statusUpdatedAt;
        this._age.text = ts > 0 ? formatAge(Date.now() - ts) : '';
    }

    _paintTimeline(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            const to = Date.now();
            const from = to - this._timelineMs;

            // Unknown history: a faint track.
            cr.setSourceRGBA(0.5, 0.5, 0.5, 0.15);
            cr.rectangle(0, 0, w, h);
            cr.fill();

            for (const seg of this._history.segments(this._session.key, from, to)) {
                const x0 = (seg.start - from) / (to - from) * w;
                const x1 = (seg.end - from) / (to - from) * w;
                cr.setSourceRGBA(...TIMELINE_RGBA[seg.status]);
                cr.rectangle(x0, 0, Math.max(1, x1 - x0), h);
                cr.fill();
            }
            // "now" marker
            cr.setSourceRGBA(1, 1, 1, 0.6);
            cr.rectangle(w - 1, 0, 1, h);
            cr.fill();
        } finally {
            cr.$dispose();
        }
    }
});
