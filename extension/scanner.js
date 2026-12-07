// Finds running Claude Code sessions in every Claude profile and gathers what
// the indicator shows about them. Works with or without cswap (claude-swap):
//
//   profiles  ~/.claude (default), cswap profiles, extra dirs from settings,
//             and any CLAUDE_CONFIG_DIR used by a running claude process
//   sessions  <config-dir>/sessions/<pid>.json, Claude Code's own registry
//   accounts  <config-dir>/.claude.json (~/.claude.json for the default),
//             plus cswap's sequence.json for numbers and aliases
//   quota     cswap's cache/usage.json or Claude's cachedUsageUtilization,
//             whichever is newer; no network calls
//   activity  the tail of each session's transcript (see activity.js)
//
// Pure GLib/Gio: no GNOME Shell imports, so it runs under plain `gjs -m` too.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {TranscriptReader, transcriptPath} from './activity.js';
import {shortenPath} from './format.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async', 'enumerate_children_finish');
Gio._promisify(Gio.File.prototype, 'query_info_async', 'query_info_finish');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async', 'next_files_finish');
Gio._promisify(Gio.FileEnumerator.prototype, 'close_async', 'close_finish');

const SWEEP_SECONDS = 3;
const DEBOUNCE_MS = 250;
const ACCOUNT_REREAD_MS = 30_000; // .claude.json is large and rewritten often
const PROFILE_DIR_RE = /^(\d+)-(.+)$/;
const STATUS_ORDER = {waiting: 0, busy: 1, idle: 2};

const decoder = new TextDecoder('utf-8');

const isCancelled = e => e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);

/**
 * Field 22 (starttime, clock ticks since boot) of a /proc/<pid>/stat line.
 * The command name sits in parentheses and may contain spaces or ")", so
 * fields are counted from the last closing parenthesis, as cswap does.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function statStartTicks(text) {
    const rest = text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/);
    // rest[0] is field 3 (state), so field 22 is rest[19].
    return rest.length > 19 && /^\d+$/.test(rest[19]) ? rest[19] : null;
}

/**
 * Text of /proc/<pid>/<name>, read without blocking the shell.
 *
 * @param {number} pid
 * @param {string} name such as 'stat' or 'environ'
 * @param {Gio.Cancellable|null} [cancellable]
 * @returns {Promise<string>}
 */
export async function readProc(pid, name, cancellable = null) {
    const [bytes] = await Gio.File.new_for_path(`/proc/${pid}/${name}`).load_contents_async(cancellable);
    return decoder.decode(bytes);
}

/** The start ticks of `pid`; null when it does not exist; '' when unreadable. */
async function procStart(pid, cancellable = null) {
    try {
        return statStartTicks(await readProc(pid, 'stat', cancellable)) ?? '';
    } catch (e) {
        if (isCancelled(e))
            throw e;
        return e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) ? null : '';
    }
}

/**
 * Is the process at `pid` still the claude that wrote a record stamped
 * `procStart`? Mirrors the Linux branch of cswap's pid_matches_record():
 * a missing /proc entry means dead, a different start time means the pid was
 * recycled, and anything we cannot determine counts as live.
 *
 * @param {number} pid
 * @param {string|undefined} recordStart
 * @param {Gio.Cancellable|null} [cancellable]
 * @returns {Promise<boolean>}
 */
export async function isRecordLive(pid, recordStart, cancellable = null) {
    const ticks = await procStart(pid, cancellable);
    if (ticks === null)
        return false;
    if (typeof recordStart !== 'string' || !/^\d+$/.test(recordStart) || ticks === '')
        return true;
    return ticks === recordStart;
}

/** CLAUDE_CONFIG_DIR from a process environment, or null when unset/empty. */
async function configDirOf(pid, cancellable = null) {
    try {
        for (const entry of (await readProc(pid, 'environ', cancellable)).split('\0')) {
            if (entry.startsWith('CLAUDE_CONFIG_DIR='))
                return entry.slice('CLAUDE_CONFIG_DIR='.length) || null;
        }
    } catch (e) {
        if (isCancelled(e))
            throw e;
        // gone, or not ours
    }
    return null;
}

function canonical(path) {
    return GLib.canonicalize_filename(path, null).replace(/(.)\/+$/, '$1');
}

function normalizeStatus(status) {
    return status in STATUS_ORDER ? status : 'idle';
}

function basename(path) {
    return path ? GLib.path_get_basename(path) : '';
}

function parseTime(iso) {
    const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
    return Number.isFinite(t) ? t : null;
}

/** Usage from cswap's usage.json entry (fetchedAt in seconds, pct). */
export function usageFromCswap(entry) {
    const good = entry?.lastGood;
    if (!good || typeof good !== 'object')
        return null;
    const win = w => (w && typeof w.pct === 'number' ? {pct: w.pct, resetsAt: parseTime(w.resets_at)} : null);
    const usage = {
        fiveHour: win(good.five_hour),
        sevenDay: win(good.seven_day),
        fetchedAt: typeof entry.fetchedAt === 'number' ? entry.fetchedAt * 1000 : 0,
        source: 'cswap',
    };
    return usage.fiveHour || usage.sevenDay ? usage : null;
}

/** Usage from Claude's own cachedUsageUtilization (fetchedAtMs, utilization). */
export function usageFromClaude(cache) {
    const u = cache?.utilization;
    if (!u || typeof u !== 'object')
        return null;
    const win = w => {
        const pct = w?.utilization_precise ?? w?.utilization;
        return typeof pct === 'number' ? {pct, resetsAt: parseTime(w.resets_at)} : null;
    };
    const usage = {
        fiveHour: win(u.five_hour),
        sevenDay: win(u.seven_day),
        fetchedAt: typeof cache.fetchedAtMs === 'number' ? cache.fetchedAtMs : 0,
        source: 'claude',
    };
    return usage.fiveHour || usage.sevenDay ? usage : null;
}

/** The account bits of a .claude.json: who is signed in and their quota. */
function accountFromClaudeJson(data) {
    const oa = data?.oauthAccount ?? {};
    const cache = data?.cachedUsageUtilization;
    // After an account switch the cache can still describe the previous account.
    const sameAccount = !cache?.accountUuid || !oa.accountUuid || cache.accountUuid === oa.accountUuid;
    return {
        email: typeof oa.emailAddress === 'string' ? oa.emailAddress : '',
        accountUuid: typeof oa.accountUuid === 'string' ? oa.accountUuid : '',
        usage: sameAccount ? usageFromClaude(cache) : null,
    };
}

export class SessionScanner {
    /**
     * @param {object} params
     * @param {string} [params.homeDir] defaults to the user's home
     * @param {string} [params.dataDir] defaults to $XDG_DATA_HOME (~/.local/share)
     * @param {string} [params.runtimeDir] defaults to $XDG_RUNTIME_DIR
     * @param {boolean} [params.includeBackground] also list bg/daemon/sdk sessions
     * @param {boolean} [params.discoverConfigDirs] find CLAUDE_CONFIG_DIRs of running claudes
     * @param {string[]} [params.extraConfigDirs] more config dirs to watch
     * @param {boolean} [params.readActivity] read transcripts for live activity
     * @param {number} [params.accountRereadMs] min interval between .claude.json reads
     * @param {(model: object) => void} [params.onUpdate]
     */
    constructor({
        homeDir, dataDir, runtimeDir, includeBackground = false, discoverConfigDirs = true,
        extraConfigDirs = [], readActivity = true, accountRereadMs = ACCOUNT_REREAD_MS, onUpdate = null,
    } = {}) {
        this._homeDir = homeDir ?? GLib.get_home_dir();
        this._dataDir = dataDir ?? GLib.get_user_data_dir();
        this._socksDir = GLib.build_filenamev([runtimeDir ?? GLib.get_user_runtime_dir(), 'cc-socks']);
        this._swapDir = GLib.build_filenamev([this._dataDir, 'claude-swap']);
        this._profilesRoot = GLib.build_filenamev([this._swapDir, 'sessions']);
        this._sequencePath = GLib.build_filenamev([this._swapDir, 'sequence.json']);
        this._usagePath = GLib.build_filenamev([this._swapDir, 'cache', 'usage.json']);

        this.includeBackground = includeBackground;
        this.discoverConfigDirs = discoverConfigDirs;
        this.extraConfigDirs = extraConfigDirs;
        this.readActivity = readActivity;
        this._accountRereadMs = accountRereadMs;
        this._onUpdate = onUpdate;

        this._cancellable = new Gio.Cancellable();
        this._transcripts = new TranscriptReader(this._cancellable);
        this._recordCache = new Map(); // session json path -> last parsed record
        this._jsonCache = new Map(); // json path -> {mtime, readAt, value}
        this._discovered = new Map(); // "pid:start" -> CLAUDE_CONFIG_DIR | null
        this._monitors = new Map(); // watched path -> Gio.FileMonitor
        this._sweepId = 0;
        this._debounceId = 0;
        this._scanning = false;
        this._dirty = false;
        this._destroyed = false;
    }

    /** Start watching: an immediate scan, file monitors and a liveness sweep. */
    start() {
        this._sweepId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SWEEP_SECONDS, () => {
            this.requestScan();
            return GLib.SOURCE_CONTINUE;
        });
        this.requestScan();
    }

    /** Scan as soon as possible; coalesces with a scan already in flight. */
    requestScan() {
        if (this._destroyed)
            return;
        if (this._scanning) {
            this._dirty = true;
            return;
        }
        this._scanning = true;
        this.scanNow()
            .then(model => {
                if (!this._destroyed)
                    this._onUpdate?.(model);
            })
            .catch(e => {
                if (!this._destroyed && !isCancelled(e))
                    console.error(`[agent-sessions] scan failed: ${e}\n${e.stack}`);
            })
            .finally(() => {
                this._scanning = false;
                if (this._dirty && !this._destroyed) {
                    this._dirty = false;
                    this.requestScan();
                }
            });
    }

    _queueDebouncedScan() {
        if (this._debounceId || this._destroyed)
            return;
        this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DEBOUNCE_MS, () => {
            this._debounceId = 0;
            this.requestScan();
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Read every profile once and build the model. Also refreshes the set of
     * file monitors when the scanner was started.
     *
     * @returns {Promise<object>}
     */
    async scanNow() {
        const cswap = await this._readCswap();
        const profiles = await this._discoverProfiles(cswap);

        const seenRecords = new Set();
        const seenTranscripts = new Set();
        const seenPids = new Set();
        const counts = {busy: 0, waiting: 0, idle: 0};

        for (const profile of profiles) {
            await this._describeProfile(profile, cswap);

            const sessionsDir = GLib.build_filenamev([profile.dir, 'sessions']);
            const names = await this._listChildren(sessionsDir, info =>
                info.get_name().endsWith('.json'));

            for (const name of names) {
                const path = GLib.build_filenamev([sessionsDir, name]);
                seenRecords.add(path);
                const record = await this._readRecord(path);
                if (!record)
                    continue;

                const {pid} = record;
                if (seenPids.has(pid) || !await isRecordLive(pid, record.procStart, this._cancellable))
                    continue;

                const kind = record.kind ?? 'interactive';
                if (kind !== 'interactive' && !this.includeBackground)
                    continue;

                seenPids.add(pid);
                const status = normalizeStatus(record.status);
                counts[status]++;
                const cwd = typeof record.cwd === 'string' ? record.cwd : '';
                const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';

                let activity = null;
                if (this.readActivity && cwd && sessionId) {
                    const tpath = transcriptPath(profile.dir, cwd, sessionId);
                    seenTranscripts.add(tpath);
                    activity = await this._transcripts.read(tpath);
                }

                profile.sessions.push({
                    key: `${pid}:${record.procStart ?? ''}`,
                    pid,
                    sessionId,
                    name: record.name || basename(cwd) || `pid ${pid}`,
                    cwd,
                    kind,
                    entrypoint: record.entrypoint ?? '',
                    status,
                    waitingFor: typeof record.waitingFor === 'string' ? record.waitingFor : null,
                    statusUpdatedAt: Number(record.statusUpdatedAt ?? record.updatedAt ?? record.startedAt ?? 0),
                    startedAt: Number(record.startedAt ?? 0),
                    profileId: profile.id,
                    profileLabel: profile.label,
                    profileKind: profile.kind,
                    profileNumber: profile.number,
                    profileDir: profile.dir,
                    activity,
                });
            }
            profile.sessions.sort((a, b) =>
                STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
                b.statusUpdatedAt - a.statusUpdatedAt);
        }

        for (const path of [...this._recordCache.keys()]) {
            if (!seenRecords.has(path))
                this._recordCache.delete(path);
        }
        this._transcripts.retain(seenTranscripts);

        if (this._sweepId)
            this._syncMonitors(profiles);

        return {
            profiles: profiles.map(({claudeJson: _c, ...rest}) => rest),
            counts,
            total: counts.busy + counts.waiting + counts.idle,
            cswapInstalled: cswap.installed,
        };
    }

    /** cswap's account table and usage cache, when cswap is installed. */
    async _readCswap() {
        const sequence = await this._readJson(this._sequencePath, 0, data => {
            const byNumber = new Map();
            for (const [num, acct] of Object.entries(data?.accounts ?? {})) {
                byNumber.set(String(num), {
                    email: typeof acct?.email === 'string' ? acct.email : '',
                    alias: typeof acct?.alias === 'string' ? acct.alias : '',
                });
            }
            return {active: data?.activeAccountNumber ?? null, byNumber};
        });
        const usage = await this._readJson(this._usagePath, 0, data => {
            const byNumber = new Map();
            for (const [num, entry] of Object.entries(data?.accounts ?? {})) {
                const u = usageFromCswap(entry);
                if (u)
                    byNumber.set(String(num), u);
            }
            return byNumber;
        });
        return {
            installed: sequence !== null || GLib.file_test(this._profilesRoot, GLib.FileTest.IS_DIR),
            active: sequence?.active ?? null,
            accounts: sequence?.byNumber ?? new Map(),
            usage: usage ?? new Map(),
        };
    }

    async _discoverProfiles(cswap) {
        const home = this._homeDir;
        const profiles = [{
            id: 'default',
            kind: 'default',
            number: null,
            isDefault: true,
            dir: canonical(GLib.build_filenamev([home, '.claude'])),
            claudeJson: GLib.build_filenamev([home, '.claude.json']),
            sessions: [],
        }];

        if (cswap.installed) {
            const names = await this._listChildren(this._profilesRoot, info =>
                info.get_file_type() === Gio.FileType.DIRECTORY && PROFILE_DIR_RE.test(info.get_name()));
            const cswapProfiles = names.map(name => {
                const [, num, slug] = PROFILE_DIR_RE.exec(name);
                const dir = canonical(GLib.build_filenamev([this._profilesRoot, name]));
                return {
                    id: name, kind: 'cswap', number: Number(num), slug, isDefault: false,
                    dir, claudeJson: GLib.build_filenamev([dir, '.claude.json']), sessions: [],
                };
            });
            cswapProfiles.sort((a, b) => a.number - b.number);
            profiles.push(...cswapProfiles);
        }

        const known = new Set(profiles.map(p => p.dir));
        const extra = (this.extraConfigDirs ?? [])
            .filter(d => typeof d === 'string' && d.trim())
            .map(d => d.trim().replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home));
        const discovered = await this._discoverConfigDirs();
        for (const raw of [...extra, ...discovered]) {
            const dir = canonical(raw);
            if (known.has(dir) || !GLib.file_test(dir, GLib.FileTest.IS_DIR))
                continue;
            known.add(dir);
            profiles.push({
                id: dir, kind: 'custom', number: null, isDefault: false,
                dir, claudeJson: GLib.build_filenamev([dir, '.claude.json']), sessions: [],
            });
        }
        return profiles;
    }

    /** CLAUDE_CONFIG_DIR of every running claude, found via its messaging socket. */
    async _discoverConfigDirs() {
        if (!this.discoverConfigDirs)
            return [];
        const names = await this._listChildren(this._socksDir, info => /^\d+\.sock$/.test(info.get_name()));
        const live = new Set();
        const dirs = new Set();
        for (const name of names) {
            const pid = parseInt(name, 10);
            const start = await procStart(pid, this._cancellable);
            if (start === null)
                continue;
            const key = `${pid}:${start}`;
            live.add(key);
            if (!this._discovered.has(key))
                this._discovered.set(key, await configDirOf(pid, this._cancellable));
            const dir = this._discovered.get(key);
            if (dir)
                dirs.add(dir);
        }
        for (const key of [...this._discovered.keys()]) {
            if (!live.has(key))
                this._discovered.delete(key);
        }
        return [...dirs];
    }

    /** Label, email and quota of a profile. */
    async _describeProfile(profile, cswap) {
        const info = await this._readJson(profile.claudeJson, this._accountRereadMs, accountFromClaudeJson);

        let num = profile.number !== null ? String(profile.number) : null;
        if (num === null && info?.email) {
            for (const [n, acct] of cswap.accounts) {
                if (acct.email && acct.email.toLowerCase() === info.email.toLowerCase())
                    num = n;
            }
        }
        if (num === null && profile.isDefault && !info?.email && cswap.active !== null)
            num = String(cswap.active);

        const acct = num !== null ? cswap.accounts.get(num) : null;
        const email = acct?.email || info?.email || '';
        const who = [acct?.alias, email].filter(Boolean).join(' · ');
        const numbered = num !== null ? `#${num}${who ? ` ${who}` : ''}` : who;

        if (profile.kind === 'cswap')
            profile.label = `#${num} ${who || profile.slug}`;
        else if (profile.isDefault)
            profile.label = `Default (~/.claude)${numbered ? ` · ${numbered}` : ''}`;
        else
            // Who first: a long path would otherwise push the email out of view.
            profile.label = numbered ? `${numbered} · ${shortenPath(profile.dir)}` : shortenPath(profile.dir);

        profile.email = email;
        const candidates = [num !== null ? cswap.usage.get(num) : null, info?.usage].filter(Boolean);
        profile.usage = candidates.sort((a, b) => b.fetchedAt - a.fetchedAt)[0] ?? null;
        delete profile.slug;
    }

    /**
     * Parse a JSON file through `extract`, re-reading it only when its mtime
     * changed and at most every `minIntervalMs`. Null when missing/unreadable.
     */
    async _readJson(path, minIntervalMs, extract) {
        const now = Date.now();
        const cached = this._jsonCache.get(path);
        if (cached && now - cached.readAt < minIntervalMs)
            return cached.value;

        const file = Gio.File.new_for_path(path);
        let mtime;
        try {
            const info = await file.query_info_async('standard::size,time::modified,time::modified-usec',
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, this._cancellable);
            mtime = `${info.get_modification_date_time()?.to_unix_usec() ?? 0}:${info.get_size()}`;
        } catch (e) {
            if (isCancelled(e))
                throw e;
            this._jsonCache.delete(path);
            return null;
        }
        if (cached && cached.mtime === mtime) {
            cached.readAt = now;
            return cached.value;
        }
        try {
            const [bytes] = await file.load_contents_async(this._cancellable);
            const value = extract(JSON.parse(decoder.decode(bytes)));
            this._jsonCache.set(path, {mtime, readAt: now, value});
            return value;
        } catch (e) {
            if (isCancelled(e))
                throw e;
            return cached?.value ?? null; // mid-write: keep the last good reading
        }
    }

    /** Child names of `dirPath` accepted by `filter`; [] when it can't be listed. */
    async _listChildren(dirPath, filter) {
        const names = [];
        let enumerator;
        try {
            enumerator = await Gio.File.new_for_path(dirPath).enumerate_children_async(
                'standard::name,standard::type', Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT, this._cancellable);
            for (;;) {
                const infos = await enumerator.next_files_async(64, GLib.PRIORITY_DEFAULT, this._cancellable);
                if (infos.length === 0)
                    break;
                for (const info of infos) {
                    if (filter(info))
                        names.push(info.get_name());
                }
            }
        } catch (e) {
            if (isCancelled(e))
                throw e;
        } finally {
            enumerator?.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
        }
        return names;
    }

    /**
     * Parse one registry file. A file caught mid-write keeps its last good
     * reading, so the indicator does not flicker. `.key` files (peer tokens)
     * are never opened: callers only pass `*.json`.
     */
    async _readRecord(path) {
        try {
            const [bytes] = await Gio.File.new_for_path(path).load_contents_async(this._cancellable);
            const data = JSON.parse(decoder.decode(bytes));
            if (data === null || typeof data !== 'object' || !Number.isInteger(data.pid) || data.pid <= 1)
                throw new Error('not a session record');
            this._recordCache.set(path, data);
            return data;
        } catch (e) {
            if (isCancelled(e))
                throw e;
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                this._recordCache.delete(path);
                return null;
            }
            return this._recordCache.get(path) ?? null;
        }
    }

    _syncMonitors(profiles) {
        const wanted = new Map([[this._profilesRoot, 'dir'], [this._sequencePath, 'file']]);
        for (const p of profiles)
            wanted.set(GLib.build_filenamev([p.dir, 'sessions']), 'dir');

        for (const [path, monitor] of this._monitors) {
            if (!wanted.has(path)) {
                monitor.cancel();
                this._monitors.delete(path);
            }
        }
        for (const [path, type] of wanted) {
            if (this._monitors.has(path) || !GLib.file_test(path, GLib.FileTest.EXISTS))
                continue;
            try {
                const file = Gio.File.new_for_path(path);
                const monitor = type === 'dir'
                    ? file.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null)
                    : file.monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
                monitor.connect('changed', () => this._queueDebouncedScan());
                this._monitors.set(path, monitor);
            } catch (e) {
                console.warn(`[agent-sessions] cannot watch ${path}: ${e}`);
            }
        }
    }

    destroy() {
        this._destroyed = true;
        this._cancellable.cancel();
        if (this._sweepId) {
            GLib.source_remove(this._sweepId);
            this._sweepId = 0;
        }
        if (this._debounceId) {
            GLib.source_remove(this._debounceId);
            this._debounceId = 0;
        }
        for (const monitor of this._monitors.values())
            monitor.cancel();
        this._monitors.clear();
        this._recordCache.clear();
        this._jsonCache.clear();
        this._discovered.clear();
        this._onUpdate = null;
    }
}
