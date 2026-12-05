// Run: gjs -m test/transitions.test.js

import GLib from 'gi://GLib';
import System from 'system';

import {TransitionTracker} from '../extension/transitions.js';
import {formatAge, shortenPath, capitalize, formatCountdown, formatTokens, usageLevel, liveWindow, describeActivity} from '../extension/format.js';

let failures = 0;
let passes = 0;

function eq(actual, expected, message) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a === e) {
        passes++;
    } else {
        failures++;
        printerr(`FAIL: ${message}\n  expected ${e}\n  actual   ${a}`);
    }
}

const sleep = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

const session = (key, status, extra = {}) => ({key, name: key, status, ...extra});
const model = (...sessions) => ({profiles: [{sessions: sessions.slice(0, 2)}, {sessions: sessions.slice(2)}]});

async function main() {
    // --- format helpers
    eq([formatAge(0), formatAge(59_999), formatAge(60_000), formatAge(3_599_999), formatAge(3_600_000),
        formatAge(86_400_000 * 2), formatAge(-5)], ['0s', '59s', '1m', '59m', '1h', '2d', '0s'], 'formatAge buckets');

    const NOW = 1_000_000_000;
    eq([liveWindow({pct: 40, resetsAt: NOW - 1}, NOW), liveWindow({pct: 40, resetsAt: NOW + 1}, NOW)?.pct,
        liveWindow({pct: 40, resetsAt: null}, NOW)?.pct, liveWindow(null, NOW)],
    [null, 40, 40, null], 'liveWindow hides a window that already reset');
    eq([formatCountdown(44 * 60_000), formatCountdown(3 * 3_600_000 + 12 * 60_000), formatCountdown(38 * 3_600_000), formatCountdown(-1)],
        ['44m', '3h 12m', '1d 14h', '0m'], 'formatCountdown');
    eq([formatTokens(512), formatTokens(152_012), formatTokens(1_234_567), formatTokens(undefined)], ['512', '152k', '1.23M', '?'], 'formatTokens');
    eq([usageLevel(10), usageLevel(50), usageLevel(80)], ['low', 'mid', 'high'], 'usageLevel');
    const tool = {kind: 'tool', tool: 'Bash', detail: 'Run the tests'};
    eq([
        describeActivity({status: 'busy', activity: {current: tool}}),
        describeActivity({status: 'busy', activity: {current: {kind: 'thinking'}}}),
        describeActivity({status: 'busy', activity: null}),
        describeActivity({status: 'waiting', waitingFor: 'permission prompt', activity: {current: tool}}),
        describeActivity({status: 'waiting', activity: null}),
        describeActivity({status: 'idle', activity: {lastPrompt: 'fix it'}}),
    ], ['Bash · Run the tests', 'Thinking…', 'Working', 'Needs you: Permission prompt · Bash · Run the tests',
        'Needs you: Waiting for input', 'Idle · last: “fix it”'], 'describeActivity');
    const home = GLib.get_home_dir();
    eq([shortenPath(`${home}/a/b`), shortenPath(home), shortenPath('/etc'), shortenPath(`${home}x/y`), shortenPath('')],
        ['~/a/b', '~', '/etc', `${home}x/y`, ''], 'shortenPath');
    eq([capitalize('input needed'), capitalize('')], ['Input needed', ''], 'capitalize');

    // --- transitions
    const events = [];
    const tracker = new TransitionTracker({
        finishDelayMs: 60,
        onWaiting: (s, before) => events.push(['waiting', s.key, before]),
        onWaitingResolved: key => events.push(['resolved', key]),
        onFinished: s => events.push(['finished', s.key, s.name]),
    });
    const take = () => events.splice(0);

    tracker.update(model(session('a', 'waiting'), session('b', 'idle')));
    eq(take(), [], 'first model only seeds state');

    tracker.update(model(session('a', 'busy'), session('b', 'busy'), session('c', 'waiting')));
    eq(take(), [['resolved', 'a']], 'waiting -> busy resolves; idle -> busy is silent; new waiting session is silent');

    tracker.update(model(session('a', 'idle'), session('b', 'busy'), session('c', 'waiting')));
    eq(take(), [], 'busy -> idle does not fire immediately');
    tracker.update(model(session('a', 'idle', {name: 'renamed-at-turn-end'}), session('b', 'busy'), session('c', 'waiting')));
    await sleep(150);
    eq(take(), [['finished', 'a', 'renamed-at-turn-end']], 'finished fires after the delay with the latest name');

    tracker.update(model(session('a', 'idle'), session('b', 'idle'), session('c', 'waiting')));
    tracker.update(model(session('a', 'idle'), session('b', 'busy'), session('c', 'waiting')));
    await sleep(150);
    eq(take(), [], 'idle flicker (busy -> idle -> busy within the delay) is silent');

    tracker.update(model(session('a', 'waiting'), session('b', 'busy'), session('c', 'waiting')));
    eq(take(), [['waiting', 'a', 'idle']], 'idle -> waiting notifies, passing the previous status');

    tracker.update(model(session('b', 'idle'), session('c', 'waiting')));
    eq(take(), [['resolved', 'a']], 'a waiting session that disappears is resolved');
    tracker.update(model(session('c', 'waiting')));
    await sleep(150);
    eq(take(), [], 'a session that ends before the finish delay does not notify');

    tracker.update(model(session('c', 'busy')));
    eq(take(), [['resolved', 'c']], 'c leaves waiting');
    tracker.update(model(session('c', 'idle')));
    tracker.destroy();
    await sleep(150);
    eq(take(), [], 'destroy cancels pending finished notifications');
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
