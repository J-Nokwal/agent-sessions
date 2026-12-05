// Desktop notifications for session state changes (rules in transitions.js).
// A "needs you" notification is withdrawn once the session stops waiting.

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {describeActivity, shortenPath} from './format.js';
import {TransitionTracker} from './transitions.js';

// Claude reports "dialog open" both for its own local dialogs the user opens
// from the prompt (/model, /config, ...) and for dialogs that block a turn
// (usage credits ran out, fallback model, auto-mode checks). The first kind
// starts from idle and is not worth a notification; the second starts from
// busy and is.
function isSelfOpenedDialog(session, previousStatus) {
    return session.waitingFor === 'dialog open' && previousStatus === 'idle';
}

export class SessionNotifier {
    /**
     * @param {object} params
     * @param {Gio.Settings} params.settings
     * @param {Gio.Icon} params.gicon
     * @param {() => void} [params.onActivate] called when a notification is clicked
     */
    constructor({settings, gicon, onActivate = null}) {
        this._settings = settings;
        this._gicon = gicon;
        this._onActivate = onActivate;
        this._source = null;
        this._waitingNotes = new Map(); // session key -> MessageTray.Notification

        this._tracker = new TransitionTracker({
            onWaiting: (session, before) => this._notifyWaiting(session, before),
            onWaitingResolved: key => this._withdrawWaiting(key),
            onFinished: session => this._notifyFinished(session),
        });
    }

    update(model) {
        this._tracker.update(model);
    }

    _notifyWaiting(session, previousStatus) {
        if (!this._settings.get_boolean('notify-waiting') || isSelfOpenedDialog(session, previousStatus))
            return;
        this._withdrawWaiting(session.key);
        const notification = this._post({
            title: `${session.name} needs you`,
            // e.g. "Permission prompt · Bash · Run the tests · #5 me@example.com"
            body: `${describeActivity(session).replace(/^Needs you: /, '')} · ${session.profileLabel}`,
            urgency: MessageTray.Urgency.HIGH,
        });
        this._waitingNotes.set(session.key, notification);
        notification.connect('destroy', () => {
            if (this._waitingNotes.get(session.key) === notification)
                this._waitingNotes.delete(session.key);
        });
    }

    _withdrawWaiting(key) {
        const notification = this._waitingNotes.get(key);
        if (!notification)
            return;
        this._waitingNotes.delete(key);
        notification.destroy(MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
    }

    _notifyFinished(session) {
        if (!this._settings.get_boolean('notify-finished'))
            return;
        this._post({
            title: `${session.name} finished`,
            body: [
                session.activity?.lastPrompt ? `“${session.activity.lastPrompt}”` : null,
                session.profileLabel,
                shortenPath(session.cwd),
            ].filter(Boolean).join(' · '),
            urgency: MessageTray.Urgency.NORMAL,
        });
    }

    _post({title, body, urgency}) {
        if (!this._source) {
            this._source = new MessageTray.Source({title: 'Claude Sessions', icon: this._gicon});
            // A source destroys itself once its last notification is gone.
            this._source.connect('destroy', () => {
                this._source = null;
            });
            Main.messageTray.add(this._source);
        }
        const notification = new MessageTray.Notification({source: this._source, title, body, urgency});
        notification.connect('activated', () => this._onActivate?.());
        this._source.addNotification(notification);
        return notification;
    }

    destroy() {
        this._tracker.destroy();
        this._waitingNotes.clear();
        this._source?.destroy(MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
        this._source = null;
        this._onActivate = null;
        this._settings = null;
    }
}
