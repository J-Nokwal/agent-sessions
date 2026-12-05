// Live activity from a session's transcript:
// <config-dir>/projects/<cwd slug>/<sessionId>.jsonl.
// Only the tail is read (transcripts grow to many MB with huge lines), and
// only again once the file has changed. Pure GLib/Gio: unit-testable with gjs.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

Gio._promisify(Gio.File.prototype, 'query_info_async', 'query_info_finish');
Gio._promisify(Gio.File.prototype, 'read_async', 'read_finish');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async', 'read_bytes_finish');
Gio._promisify(Gio.InputStream.prototype, 'close_async', 'close_finish');

const TAIL_SPANS = [128 * 1024, 1024 * 1024];
const DETAIL_MAX = 90;
const WANTED = ['"type":"assistant"', '"type":"user"', '"type":"last-prompt"', '"type":"ai-title"'];

const decoder = new TextDecoder('utf-8');

/** Where Claude Code keeps a session's transcript. */
export function transcriptPath(configDir, cwd, sessionId) {
    return GLib.build_filenamev([configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`]);
}

/** "Opus 5.5" from "claude-opus-5-5"; "Sonnet 3.5" from "claude-3-5-sonnet-20241022". */
export function modelLabel(model) {
    if (typeof model !== 'string' || !model || model.startsWith('<'))
        return null;
    const cap = s => s[0].toUpperCase() + s.slice(1);
    let m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(model);
    if (m)
        return `${cap(m[1])} ${m[2]}${m[3] ? `.${m[3]}` : ''}${m[4] ? ' (1M)' : ''}`;
    m = /^claude-(\d+)(?:-(\d))?-([a-z]+)/.exec(model);
    if (m)
        return `${cap(m[3])} ${m[1]}${m[2] ? `.${m[2]}` : ''}`;
    return model;
}

/** "Bash", "github › create_issue" from "mcp__github__create_issue". */
export function toolLabel(name) {
    if (typeof name !== 'string')
        return 'Tool';
    return name.startsWith('mcp__') ? name.slice(5).replace('__', ' › ') : name;
}

function oneLine(text, max = DETAIL_MAX) {
    const s = String(text).replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A short human description of a tool call from its input. */
export function toolDetail(input) {
    if (!input || typeof input !== 'object')
        return '';
    if (typeof input.description === 'string' && input.description.trim())
        return oneLine(input.description);
    const path = input.file_path ?? input.notebook_path;
    if (typeof path === 'string')
        return oneLine(GLib.path_get_basename(path));
    for (const key of ['command', 'pattern', 'url', 'query', 'prompt', 'skill', 'subject', 'path']) {
        if (typeof input[key] === 'string' && input[key].trim())
            return oneLine(input[key]);
    }
    const first = Object.values(input).find(v => typeof v === 'string' && v.trim());
    return first ? oneLine(first) : '';
}

function promptText(content) {
    if (typeof content === 'string')
        return content;
    if (Array.isArray(content))
        return content.filter(c => c?.type === 'text').map(c => c.text).join(' ');
    return '';
}

/**
 * Pull the live state out of the end of a transcript.
 *
 * @param {string} text tail of the .jsonl file
 * @param {boolean} startsMidLine true when the tail does not start at byte 0
 * @returns {{found: boolean, model: ?string, modelLabel: ?string,
 *   contextTokens: ?number, lastPrompt: ?string, title: ?string,
 *   current: ?{kind: 'tool'|'thinking'|'text', tool?: string, detail?: string}}}
 */
export function parseTranscriptTail(text, startsMidLine) {
    const lines = text.split('\n');
    if (startsMidLine)
        lines.shift();

    const result = {
        found: false, model: null, modelLabel: null, contextTokens: null,
        lastPrompt: null, title: null, current: null,
    };
    let userAfterAssistant = null; // 'tool_result' | 'prompt'

    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!WANTED.some(w => line.includes(w)))
            continue;
        let rec;
        try {
            rec = JSON.parse(line);
        } catch {
            continue;
        }
        if (rec?.isSidechain)
            continue;

        if (rec.type === 'last-prompt' && result.lastPrompt === null && typeof rec.lastPrompt === 'string') {
            result.lastPrompt = oneLine(rec.lastPrompt, 120);
        } else if (rec.type === 'ai-title' && result.title === null && typeof rec.aiTitle === 'string') {
            result.title = rec.aiTitle;
        } else if (rec.type === 'user' && !result.found && userAfterAssistant === null) {
            const content = rec.message?.content;
            const isToolResult = Array.isArray(content) && content.some(c => c?.type === 'tool_result');
            userAfterAssistant = isToolResult ? 'tool_result' : 'prompt';
            if (!isToolResult && result.lastPrompt === null && promptText(content).trim())
                result.lastPrompt = oneLine(promptText(content), 120);
        } else if (rec.type === 'assistant' && !result.found) {
            const msg = rec.message ?? {};
            if (msg.model === '<synthetic>')
                continue;
            result.found = true;
            result.model = msg.model ?? null;
            result.modelLabel = modelLabel(msg.model);
            const u = msg.usage;
            if (u && typeof u === 'object') {
                result.contextTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) +
                    (u.cache_read_input_tokens ?? 0);
            }
            if (userAfterAssistant !== null) {
                result.current = {kind: 'thinking'};
            } else {
                const last = Array.isArray(msg.content) ? msg.content.at(-1) : null;
                if (last?.type === 'tool_use')
                    result.current = {kind: 'tool', tool: toolLabel(last.name), detail: toolDetail(last.input)};
                else if (last?.type === 'text')
                    result.current = {kind: 'text'};
                else
                    result.current = {kind: 'thinking'};
            }
        }
        if (result.found && result.lastPrompt !== null && result.title !== null)
            break;
    }
    return result;
}

export class TranscriptReader {
    constructor(cancellable = null) {
        this._cancellable = cancellable;
        this._cache = new Map(); // path -> {size, mtime, result}
    }

    /** Activity for one transcript, or null when it does not exist. */
    async read(path) {
        const file = Gio.File.new_for_path(path);
        let info;
        try {
            info = await file.query_info_async('standard::size,time::modified,time::modified-usec',
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, this._cancellable);
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            this._cache.delete(path);
            return null;
        }
        const size = info.get_size();
        const mtime = info.get_modification_date_time()?.to_unix_usec() ?? 0;
        const cached = this._cache.get(path);
        if (cached && cached.size === size && cached.mtime === mtime)
            return cached.result;

        let result = null;
        try {
            for (const span of TAIL_SPANS) {
                const start = Math.max(0, size - span);
                // eslint-disable-next-line no-await-in-loop
                const text = await this._readRange(file, start, size - start);
                result = parseTranscriptTail(text, start > 0);
                if (result.found || start === 0)
                    break;
            }
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            return cached?.result ?? null;
        }
        this._cache.set(path, {size, mtime, result});
        return result;
    }

    async _readRange(file, offset, length) {
        const stream = await file.read_async(GLib.PRIORITY_LOW, this._cancellable);
        try {
            if (offset > 0)
                stream.seek(offset, GLib.SeekType.SET, this._cancellable);
            const chunks = [];
            let total = 0;
            while (total < length) {
                // eslint-disable-next-line no-await-in-loop
                const bytes = await stream.read_bytes_async(Math.min(length - total, 256 * 1024),
                    GLib.PRIORITY_LOW, this._cancellable);
                const n = bytes.get_size();
                if (n === 0)
                    break;
                chunks.push(bytes.toArray());
                total += n;
            }
            const all = new Uint8Array(total);
            let at = 0;
            for (const c of chunks) {
                all.set(c, at);
                at += c.length;
            }
            return decoder.decode(all);
        } finally {
            stream.close_async(GLib.PRIORITY_LOW, null).catch(() => {});
        }
    }

    /** Forget transcripts that are no longer read. */
    retain(paths) {
        for (const path of [...this._cache.keys()]) {
            if (!paths.has(path))
                this._cache.delete(path);
        }
    }
}
