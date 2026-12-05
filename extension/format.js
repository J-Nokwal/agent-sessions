// Small pure helpers shared by the indicator and the notifier.

import GLib from 'gi://GLib';

const HOME = GLib.get_home_dir();

/** "~/x" for paths under the home directory. */
export function shortenPath(path) {
    if (!path)
        return '';
    if (path === HOME)
        return '~';
    return path.startsWith(`${HOME}/`) ? `~${path.slice(HOME.length)}` : path;
}

/** Compact age: 12s, 35m, 3h, 2d. */
export function formatAge(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60)
        return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60)
        return `${m}m`;
    const h = Math.floor(m / 60);
    return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** "Input needed" from "input needed". */
export function capitalize(text) {
    return text ? text[0].toUpperCase() + text.slice(1) : text;
}

/** 51k, 1.20M; "?" when unknown. */
export function formatTokens(n) {
    if (typeof n !== 'number' || !Number.isFinite(n))
        return '?';
    if (n < 1000)
        return `${n}`;
    if (n < 1_000_000)
        return `${Math.round(n / 1000)}k`;
    return `${(n / 1_000_000).toFixed(2)}M`;
}

/** Quota severity class: low (< 50 %), mid (< 80 %), high. */
export function usageLevel(pct) {
    if (pct >= 80)
        return 'high';
    return pct >= 50 ? 'mid' : 'low';
}

/** "Bash · Run the tests" for a tool call in an activity record. */
function describeTool(current) {
    return current.detail ? `${current.tool} · ${current.detail}` : current.tool;
}

/** One line saying what a session is doing, from its status and transcript. */
export function describeActivity(session) {
    const current = session.activity?.current;
    const tool = current?.kind === 'tool' ? describeTool(current) : null;
    if (session.status === 'waiting') {
        const why = capitalize(session.waitingFor ?? 'waiting for input');
        return tool ? `Needs you: ${why} · ${tool}` : `Needs you: ${why}`;
    }
    if (session.status === 'busy') {
        if (tool)
            return tool;
        if (current?.kind === 'text')
            return 'Writing a reply…';
        return current ? 'Thinking…' : 'Working';
    }
    const last = session.activity?.lastPrompt;
    return last ? `Idle · last: “${last}”` : 'Idle';
}

/** Countdown until a reset: 45m, 3h 12m, 1d 14h. */
export function formatCountdown(ms) {
    const m = Math.max(0, Math.round(ms / 60_000));
    if (m < 60)
        return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24)
        return `${h}h ${m % 60}m`;
    return `${Math.floor(h / 24)}d ${h % 24}h`;
}

// GType names are global to the shell process. Suffixing them with a hash of
// this file's location lets load-live.sh load a fresh copy of the extension
// (from a new directory) into a running shell without a name clash.
const TYPE_SUFFIX = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, import.meta.url, -1).slice(0, 12);

/** A GTypeName that is unique per loaded copy of the extension. */
export function gtypeName(name) {
    return `${name}_${TYPE_SUFFIX}`;
}

/** A quota window, or null once it has reset (its percentage is then stale). */
export function liveWindow(win, now = Date.now()) {
    return win && !(win.resetsAt && win.resetsAt <= now) ? win : null;
}
