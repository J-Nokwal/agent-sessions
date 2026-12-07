// Run: gjs -m test/scanner.test.js
// Builds a fake ~/.claude + claude-swap tree in a temp dir, backed by real
// `sleep` processes so the /proc liveness checks are exercised for real.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import System from 'system';

import {SessionScanner, statStartTicks, isRecordLive} from '../extension/scanner.js';

Gio._promisify(Gio.Subprocess.prototype, 'wait_async', 'wait_finish');

const decoder = new TextDecoder();
let failures = 0;
let passes = 0;

function check(cond, message) {
    if (cond) {
        passes++;
    } else {
        failures++;
        printerr(`FAIL: ${message}`);
    }
}

function eq(actual, expected, message) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    check(a === e, `${message}\n  expected ${e}\n  actual   ${a}`);
}

function write(path, contents) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
}

function procStartOf(pid) {
    const [, bytes] = GLib.file_get_contents(`/proc/${pid}/stat`);
    return statStartTicks(decoder.decode(bytes));
}

function spawnSleeper(env = {}) {
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    for (const [k, v] of Object.entries(env))
        launcher.setenv(k, v, true);
    const proc = launcher.spawnv(['sleep', '120']);
    const pid = Number(proc.get_identifier());
    return {proc, pid, procStart: procStartOf(pid)};
}

const names = profile => profile.sessions.map(s => s.name);

async function main() {
    // --- statStartTicks: command names with spaces and parentheses
    const fields = Array.from({length: 50}, (_, i) => String(i + 3));
    fields[19] = '424242';
    eq(statStartTicks(`123 (we (ird) name) ${fields.join(' ')}`), '424242',
        'statStartTicks counts fields after the last ")"');
    eq(statStartTicks('123 (short) S 1'), null, 'statStartTicks rejects truncated lines');

    const s = Array.from({length: 6}, spawnSleeper);
    check(await isRecordLive(s[0].pid, s[0].procStart), 'live sleeper with matching procStart is live');
    check(!await isRecordLive(s[0].pid, '1'), 'live pid with a different procStart reads as recycled');
    check(!await isRecordLive(2147483000, '1'), 'pid without a /proc entry is dead');
    check(await isRecordLive(s[0].pid, undefined), 'record without procStart cannot be disproved -> live');

    const root = GLib.dir_make_tmp('agent-sessions-test-XXXXXX');
    const home = `${root}/home`;
    const data = `${root}/data`;
    const def = `${home}/.claude/sessions`;
    const swap = `${data}/claude-swap`;
    const rec = (sl, extra) => ({pid: sl.pid, procStart: sl.procStart, kind: 'interactive', entrypoint: 'cli', ...extra});

    write(`${swap}/sequence.json`, {
        activeAccountNumber: 4,
        accounts: {
            4: {email: 'four@example.com', uuid: 'x'},
            7: {email: 'seven@example.com', alias: 'work'},
        },
    });

    // Default profile
    write(`${def}/A.json`, rec(s[0], {name: 'alpha', status: 'busy', statusUpdatedAt: 1000, cwd: '/w/alpha'}));
    write(`${def}/H.json`, rec(s[1], {name: 'hotel', status: 'waiting', waitingFor: 'input needed', statusUpdatedAt: 500}));
    write(`${def}/I.json`, rec(s[2], {name: 'india', status: 'idle', statusUpdatedAt: 3000}));
    write(`${def}/J.json`, rec(s[3], {name: 'juliet', status: 'idle', statusUpdatedAt: 4000, entrypoint: 'claude-vscode'}));
    write(`${def}/B.json`, {pid: 2147483000, procStart: '5', name: 'dead', status: 'busy'});
    write(`${def}/C.json`, rec(s[4], {procStart: '1', name: 'recycled', status: 'busy'}));
    write(`${def}/D.json`, '{"pid": 12');
    write(`${def}/E.json`, rec(s[5], {kind: 'bg', name: 'echo-bg', status: 'idle', statusUpdatedAt: 2000}));
    write(`${def}/99.deadbeef.key`, rec(s[4], {name: 'KEY-LEAK', status: 'busy'}));

    // cswap profiles
    write(`${swap}/sessions/4-four_example.com/sessions/F.json`,
        rec(s[4], {status: 'waiting', waitingFor: 'permission', cwd: '/tmp/proj-f', statusUpdatedAt: 10}));
    GLib.mkdir_with_parents(`${swap}/sessions/7-seven_example.com/sessions`, 0o755);
    write(`${swap}/sessions/9-unknown_example.com/sessions/G.json`,
        rec(s[5], {name: 'golf', status: 'idle', statusUpdatedAt: 1}));
    GLib.mkdir_with_parents(`${swap}/sessions/notaprofile/sessions`, 0o755);

    // --- interactive only (default)
    const runtime = `${root}/runtime`;
    GLib.mkdir_with_parents(`${runtime}/cc-socks`, 0o700);
    const scanner = new SessionScanner({homeDir: home, dataDir: data, runtimeDir: runtime});
    let model = await scanner.scanNow();

    eq(model.profiles.map(p => p.label), [
        'Default (~/.claude) · #4 four@example.com',
        '#4 four@example.com',
        '#7 work · seven@example.com',
        '#9 unknown_example.com',
    ], 'profile labels: email, alias, slug fallback; notaprofile ignored; sorted by number');
    eq(names(model.profiles[0]), ['hotel', 'alpha', 'juliet', 'india'],
        'default: waiting > busy > idle, newest first; dead/recycled/malformed/bg/.key excluded');
    eq(names(model.profiles[1]), ['proj-f'], 'missing name falls back to cwd basename');
    eq(model.profiles[1].sessions[0].waitingFor, 'permission', 'waitingFor is carried through');
    eq(model.profiles[1].sessions[0].profileLabel, '#4 four@example.com', 'session carries its profile label');
    eq(names(model.profiles[2]), [], 'profile with no sessions is listed empty');
    eq(names(model.profiles[3]), ['golf'], 'unknown-account profile is still scanned');
    eq(model.counts, {busy: 1, waiting: 2, idle: 3}, 'counts (interactive only)');
    eq(model.total, 6, 'total (interactive only)');
    check(!JSON.stringify(model).includes('KEY-LEAK'), '.key files are never read');
    eq(model.profiles[0].sessions[1].key, `${s[0].pid}:${s[0].procStart}`, 'session key is pid:procStart');

    // --- include background: E (pid s5) now listed in default, so G (same pid) is deduplicated
    const bgScanner = new SessionScanner({homeDir: home, dataDir: data, runtimeDir: runtime, includeBackground: true});
    model = await bgScanner.scanNow();
    eq(names(model.profiles[0]), ['hotel', 'alpha', 'juliet', 'india', 'echo-bg'], 'background session listed when enabled');
    eq(names(model.profiles[3]), [], 'same pid in two registries is listed once');
    eq(model.counts, {busy: 1, waiting: 2, idle: 3}, 'counts (with background)');

    // --- a record caught mid-write keeps its last good reading
    write(`${def}/A.json`, '{"pid": ');
    model = await scanner.scanNow();
    eq(model.profiles[0].sessions.find(x => x.name === 'alpha')?.status, 'busy',
        'partial write keeps last-known state');

    write(`${def}/A.json`, rec(s[0], {name: 'alpha', status: 'idle', statusUpdatedAt: 5000}));
    model = await scanner.scanNow();
    eq(names(model.profiles[0]), ['hotel', 'alpha', 'juliet', 'india'], 'status change re-sorts (idle, newest first)');
    eq(model.counts, {busy: 0, waiting: 2, idle: 4}, 'counts follow status change');

    // --- a killed process drops out even though its file stays behind
    s[0].proc.force_exit();
    await s[0].proc.wait_async(null);
    model = await scanner.scanNow();
    check(GLib.file_test(`${def}/A.json`, GLib.FileTest.EXISTS), 'stale record still on disk');
    eq(names(model.profiles[0]), ['hotel', 'juliet', 'india'], 'killed process is no longer listed');

    // --- no cswap install at all: just the default profile
    const bare = new SessionScanner({homeDir: home, dataDir: `${root}/nothing-here`, runtimeDir: runtime});
    model = await bare.scanNow();
    eq(model.profiles.map(p => p.label), ['Default (~/.claude)'], 'works without cswap');
    eq(model.cswapInstalled, false, 'reports cswap as not installed');
    eq(names(model.profiles[0]), ['hotel', 'juliet', 'india'], 'sessions still found without cswap');

    await accountTests(root, s);

    scanner.destroy();
    bgScanner.destroy();
    bare.destroy();
    for (const sl of s.slice(1)) {
        sl.proc.force_exit();
        await sl.proc.wait_async(null);
    }
    Gio.Subprocess.new(['rm', '-rf', root], Gio.SubprocessFlags.NONE).wait(null);
}

async function accountTests(root, s) {
    // --- .claude.json labels + quota, without cswap
    const home = `${root}/home2`;
    const runtime = `${root}/runtime2`;
    GLib.mkdir_with_parents(`${runtime}/cc-socks`, 0o700);
    const now = Date.now();
    write(`${home}/.claude.json`, {
        oauthAccount: {emailAddress: 'me@example.com', accountUuid: 'acct-me'},
        cachedUsageUtilization: {
            fetchedAtMs: now - 60_000, accountUuid: 'acct-me',
            utilization: {
                five_hour: {utilization: 12, utilization_precise: 12.5, resets_at: '2030-01-01T05:00:00Z'},
                seven_day: {utilization: 40, resets_at: '2030-01-03T00:00:00Z'},
            },
        },
    });
    write(`${home}/.claude/sessions/K.json`, {pid: s[1].pid, procStart: s[1].procStart, name: 'kilo', status: 'busy',
        cwd: '/w/kilo', sessionId: 'sess-kilo', kind: 'interactive'});

    // transcript for kilo: a tool call in progress, plus a sidechain record to ignore
    const tdir = `${home}/.claude/projects/-w-kilo`;
    write(`${tdir}/sess-kilo.jsonl`, [
        {type: 'user', message: {role: 'user', content: 'please run the tests'}},
        {type: 'last-prompt', lastPrompt: 'please run the tests'},
        {type: 'assistant', message: {model: 'claude-opus-5-5', usage: {input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 50000},
            content: [{type: 'tool_use', name: 'Bash', input: {command: 'npm test', description: 'Run the test suite'}}]}},
        {type: 'assistant', isSidechain: true, message: {model: 'claude-haiku-5-5', content: [{type: 'text', text: 'sub'}]}},
    ].map(r => JSON.stringify(r)).join('\n') + '\n');

    // an extra config dir from settings, and one discovered from a running process
    const extra = `${root}/extra-profile`;
    write(`${extra}/.claude.json`, {oauthAccount: {emailAddress: 'extra@example.com'}});
    write(`${extra}/sessions/L.json`, {pid: s[2].pid, procStart: s[2].procStart, name: 'lima', status: 'idle', kind: 'interactive'});
    const found = `${root}/found-profile`;
    write(`${found}/sessions/M.json`, {pid: s[3].pid, procStart: s[3].procStart, name: 'mike', status: 'waiting', waitingFor: 'permission prompt', kind: 'interactive'});
    const finder = spawnSleeper({CLAUDE_CONFIG_DIR: found});
    write(`${runtime}/cc-socks/${finder.pid}.sock`, '');

    const scanner = new SessionScanner({
        homeDir: home, dataDir: `${root}/no-cswap`, runtimeDir: runtime,
        extraConfigDirs: [extra, `${root}/does-not-exist`], accountRereadMs: 0,
    });
    let model = await scanner.scanNow();
    eq(model.profiles.map(p => p.label), [
        'Default (~/.claude) · me@example.com',
        `extra@example.com · ${extra}`,
        found,
    ], 'no cswap: labels from .claude.json, extra dir from settings, dir discovered from a running process');
    const usage = model.profiles[0].usage;
    eq([usage?.source, usage?.fiveHour?.pct, usage?.sevenDay?.pct, usage?.fiveHour?.resetsAt],
        ['claude', 12.5, 40, Date.parse('2030-01-01T05:00:00Z')], "quota from Claude's own cache");
    eq([names(model.profiles[1]), names(model.profiles[2])], [['lima'], ['mike']], 'sessions from extra + discovered dirs');
    eq(model.profiles[2].sessions[0].profileKind, 'custom', 'discovered profile kind');

    const act = model.profiles[0].sessions[0].activity;
    eq([act?.modelLabel, act?.contextTokens, act?.lastPrompt, act?.current],
        ['Opus 5.5', 51010, 'please run the tests', {kind: 'tool', tool: 'Bash', detail: 'Run the test suite'}],
        'live activity from the transcript tail (sidechain ignored)');

    // discovery off -> the found profile disappears
    scanner.discoverConfigDirs = false;
    model = await scanner.scanNow();
    eq(model.profiles.length, 2, 'discovery can be switched off');

    // extra dirs may be written relative to the home dir (as the prefs hint suggests)
    for (const spec of ['~/../extra-profile', ' $HOME/../extra-profile/ ', '${HOME}/../extra-profile']) {
        scanner.extraConfigDirs = [spec];
        model = await scanner.scanNow();
        eq(model.profiles.map(p => p.dir).at(-1), extra, `extra dir "${spec}" is resolved against the home dir`);
    }
    scanner.extraConfigDirs = ['~/does-not-exist'];
    model = await scanner.scanNow();
    eq(model.profiles.length, 1, 'missing extra dir is skipped');

    // usage from a different account (after a switch) is ignored
    write(`${home}/.claude.json`, {
        oauthAccount: {emailAddress: 'me@example.com', accountUuid: 'acct-me'},
        cachedUsageUtilization: {fetchedAtMs: now, accountUuid: 'acct-other', utilization: {five_hour: {utilization: 99}}},
    });
    model = await scanner.scanNow();
    eq(model.profiles[0].usage, null, "quota cached for another account is ignored");

    // --- with cswap: the newer of cswap's cache and Claude's cache wins
    const data = `${root}/data2`;
    write(`${data}/claude-swap/sequence.json`, {activeAccountNumber: 3, accounts: {3: {email: 'me@example.com', alias: 'main'}}});
    write(`${data}/claude-swap/cache/usage.json`, {schemaVersion: 2, accounts: {3: {
        fetchedAt: (now - 10_000) / 1000,
        lastGood: {five_hour: {pct: 33, resets_at: '2030-01-01T06:00:00+00:00'}, seven_day: {pct: 50, resets_at: null}},
    }}});
    write(`${home}/.claude.json`, {
        oauthAccount: {emailAddress: 'me@example.com', accountUuid: 'acct-me'},
        cachedUsageUtilization: {fetchedAtMs: now - 3_600_000, accountUuid: 'acct-me', utilization: {five_hour: {utilization: 5}}},
    });
    const withSwap = new SessionScanner({homeDir: home, dataDir: data, runtimeDir: runtime, discoverConfigDirs: false, accountRereadMs: 0});
    model = await withSwap.scanNow();
    eq(model.profiles[0].label, 'Default (~/.claude) · #3 main · me@example.com', 'default profile matched to its cswap number by email');
    eq([model.profiles[0].usage?.source, model.profiles[0].usage?.fiveHour?.pct, model.profiles[0].usage?.sevenDay?.resetsAt],
        ['cswap', 33, null], "fresher cswap usage wins over Claude's older cache");

    scanner.destroy();
    withSwap.destroy();
    finder.proc.force_exit();
    await finder.proc.wait_async(null);
}

const loop = new GLib.MainLoop(null, false);
let exitCode = 0;
main()
    .catch(e => {
        printerr(`ERROR: ${e}\n${e.stack}`);
        exitCode = 2;
    })
    .finally(() => loop.quit());
loop.run();

print(`${passes} passed, ${failures} failed`);
System.exit(exitCode || (failures ? 1 : 0));
