// Turns successive scanner models into notification-worthy events. Pure
// GLib (no Shell imports), so it is unit-testable under plain gjs.
//
//   any state -> waiting : onWaiting(session, previousStatus), immediately
//   waiting -> anything  : onWaitingResolved(key), also when the session ends
//   busy -> idle         : onFinished(session), once it has stayed idle for
//                          finishDelayMs, so short idle flickers stay quiet
//
// Sessions seen for the first time only seed state: no events on startup or
// for a session you just launched.

import GLib from 'gi://GLib';

export class TransitionTracker {
    constructor({finishDelayMs = 2000, onWaiting, onWaitingResolved, onFinished}) {
        this._finishDelayMs = finishDelayMs;
        this._onWaiting = onWaiting;
        this._onWaitingResolved = onWaitingResolved;
        this._onFinished = onFinished;

        this._statuses = null; // key -> status; null until the first model
        this._sessions = new Map(); // key -> latest session object
        this._pendingFinish = new Map(); // key -> GLib source id
    }

    update(model) {
        const current = new Map();
        for (const profile of model.profiles) {
            for (const session of profile.sessions)
                current.set(session.key, session);
        }
        const previous = this._statuses;
        this._sessions = current;
        this._statuses = new Map([...current].map(([key, s]) => [key, s.status]));
        if (!previous)
            return;

        for (const [key, session] of current) {
            const before = previous.get(key);
            if (session.status !== 'idle')
                this._cancelFinish(key);
            if (before === undefined || before === session.status)
                continue;
            if (before === 'waiting')
                this._onWaitingResolved(key);
            if (session.status === 'waiting')
                this._onWaiting(session, before);
            else if (session.status === 'idle' && before === 'busy')
                this._scheduleFinish(key);
        }
        for (const [key, before] of previous) {
            if (current.has(key))
                continue;
            this._cancelFinish(key);
            if (before === 'waiting')
                this._onWaitingResolved(key);
        }
    }

    _scheduleFinish(key) {
        this._cancelFinish(key);
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._finishDelayMs, () => {
            this._pendingFinish.delete(key);
            // Use the latest reading: the session may have been renamed at
            // the end of its turn.
            const session = this._sessions.get(key);
            if (session?.status === 'idle')
                this._onFinished(session);
            return GLib.SOURCE_REMOVE;
        });
        this._pendingFinish.set(key, id);
    }

    _cancelFinish(key) {
        const id = this._pendingFinish.get(key);
        if (id) {
            GLib.source_remove(id);
            this._pendingFinish.delete(key);
        }
    }

    destroy() {
        for (const id of this._pendingFinish.values())
            GLib.source_remove(id);
        this._pendingFinish.clear();
        this._onWaiting = this._onWaitingResolved = this._onFinished = () => {};
    }
}
