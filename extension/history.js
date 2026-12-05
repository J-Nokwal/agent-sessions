// Per-session status history for the timeline strip, kept in memory.
// A session's first segment starts at its own statusUpdatedAt, so even a
// session seen for the first time shows how long it has been in its state.

export class StatusHistory {
    constructor() {
        this._byKey = new Map(); // key -> [{status, t}] in time order
    }

    /**
     * @param {object} model scanner model
     * @param {number} keepMs how much history to keep
     * @param {number} [now]
     */
    update(model, keepMs, now = Date.now()) {
        const live = new Set();
        for (const profile of model.profiles) {
            for (const s of profile.sessions) {
                live.add(s.key);
                const changedAt = Math.min(s.statusUpdatedAt || now, now);
                const segs = this._byKey.get(s.key);
                if (!segs) {
                    this._byKey.set(s.key, [{status: s.status, t: changedAt}]);
                } else if (segs.at(-1).status !== s.status) {
                    segs.push({status: s.status, t: Math.max(segs.at(-1).t, changedAt)});
                }
            }
        }
        const horizon = now - keepMs;
        for (const [key, segs] of this._byKey) {
            if (!live.has(key)) {
                this._byKey.delete(key);
                continue;
            }
            // Drop segments that ended before the horizon (keep the one spanning it).
            while (segs.length > 1 && segs[1].t <= horizon)
                segs.shift();
        }
    }

    /**
     * Segments clipped to [from, to]; time before the first known segment is
     * left out (drawn as "unknown").
     *
     * @returns {Array<{status: string, start: number, end: number}>}
     */
    segments(key, from, to) {
        const segs = this._byKey.get(key) ?? [];
        const out = [];
        for (let i = 0; i < segs.length; i++) {
            const start = Math.max(segs[i].t, from);
            const end = Math.min(i + 1 < segs.length ? segs[i + 1].t : to, to);
            if (end > start)
                out.push({status: segs[i].status, start, end});
        }
        return out;
    }

    clear() {
        this._byKey.clear();
    }
}
