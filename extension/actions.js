// What clicking a session can do: focus its window, open its folder, copy a
// command that resumes it with the right profile.

import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {readProc} from './scanner.js';

const MAX_ANCESTORS = 16;

async function parentPid(pid) {
    try {
        const text = await readProc(pid, 'stat');
        const ppid = parseInt(text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/)[1], 10);
        return Number.isInteger(ppid) ? ppid : 0;
    } catch {
        return 0;
    }
}

/** `pid` followed by its parent, grandparent, … up to (not including) init. */
async function ancestry(pid) {
    const chain = [];
    for (let i = 0; i < MAX_ANCESTORS && pid > 1; i++) {
        chain.push(pid);
        pid = await parentPid(pid);
    }
    return chain;
}

function osd(iconName, text) {
    Main.osdWindowManager.showAll(Gio.ThemedIcon.new(iconName), text);
}

/**
 * Focus the window that hosts the session: walk up from the claude process
 * (shell -> terminal agent -> terminal) until a process owns a window. When
 * one process owns several windows, prefer the one titled after the session.
 *
 * @returns {Promise<boolean>} whether a window was found
 */
export async function focusSessionWindow(session) {
    // Read /proc first; match windows only afterwards, so none can close
    // between being found and being activated.
    const chain = await ancestry(session.pid);

    const byPid = new Map();
    for (const win of global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null)) {
        const pid = win.get_pid();
        if (pid > 0) {
            if (!byPid.has(pid))
                byPid.set(pid, []);
            byPid.get(pid).push(win);
        }
    }

    for (const pid of chain) {
        const windows = byPid.get(pid);
        if (windows) {
            const win = windows.find(w => (w.get_title() ?? '').includes(session.name)) ?? windows[0];
            Main.activateWindow(win);
            return true;
        }
    }
    osd('dialog-information-symbolic', `No window found for ${session.name}`);
    return false;
}

export function openFolder(session) {
    if (!session.cwd)
        return;
    try {
        Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(session.cwd).get_uri(),
            global.create_app_launch_context(0, -1));
    } catch (e) {
        osd('dialog-error-symbolic', `Cannot open ${session.cwd}`);
        console.warn(`[agent-sessions] open folder: ${e}`);
    }
}

const quote = s => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * A shell command that resumes the session with the same profile. Note that
 * it starts a second claude on the same conversation if this one still runs.
 */
export function resumeCommand(session) {
    const cd = session.cwd ? `cd ${quote(session.cwd)} && ` : '';
    const resume = `--resume ${session.sessionId}`;
    if (session.profileKind === 'cswap' && session.profileNumber !== null)
        return `${cd}cswap run ${session.profileNumber} -- ${resume}`;
    if (session.profileKind === 'custom')
        return `${cd}CLAUDE_CONFIG_DIR=${quote(session.profileDir)} claude ${resume}`;
    return `${cd}claude ${resume}`;
}

export function copyResumeCommand(session) {
    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, resumeCommand(session));
    osd('edit-copy-symbolic', 'Resume command copied');
}

export function runAction(action, session) {
    switch (action) {
    case 'focus':
        return focusSessionWindow(session).catch(e => {
            console.warn(`[agent-sessions] focus window: ${e}`);
            return false;
        });
    case 'folder':
        return openFolder(session);
    case 'copy-resume':
        return copyResumeCommand(session);
    default:
        return undefined;
    }
}
