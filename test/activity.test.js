// Run: gjs -m test/activity.test.js [path/to/real-transcript.jsonl]

import GLib from 'gi://GLib';
import System from 'system';

import {modelLabel, toolLabel, toolDetail, parseTranscriptTail, transcriptPath, TranscriptReader} from '../extension/activity.js';
import {StatusHistory} from '../extension/history.js';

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

const jsonl = recs => `${recs.map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`;
const assistant = (content, extra = {}) => ({type: 'assistant', message: {model: 'claude-sonnet-5-5', content, ...extra}});

async function main() {
    // --- labels
    eq([modelLabel('claude-opus-5-5'), modelLabel('claude-fable-5-2'), modelLabel('claude-sonnet-4-5-20250929'),
        modelLabel('claude-3-5-sonnet-20241022'), modelLabel('claude-opus-4-6[1m]'), modelLabel('<synthetic>'), modelLabel('gpt-x')],
    ['Opus 5.5', 'Fable 5.2', 'Sonnet 4.5', 'Sonnet 3.5', 'Opus 4.6 (1M)', null, 'gpt-x'], 'modelLabel');
    eq([toolLabel('Bash'), toolLabel('mcp__github__create_issue'), toolLabel(undefined)],
        ['Bash', 'github › create_issue', 'Tool'], 'toolLabel');
    eq([toolDetail({command: 'ls', description: 'List files'}), toolDetail({file_path: '/a/b/indicator.js', old_string: 'x'}),
        toolDetail({pattern: 'foo.*bar'}), toolDetail({command: 'echo   a\n  b'}), toolDetail(null), toolDetail({n: 1})],
    ['List files', 'indicator.js', 'foo.*bar', 'echo a b', '', ''], 'toolDetail');
    eq(toolDetail({description: 'x'.repeat(200)}).length, 90, 'toolDetail truncates');
    eq(transcriptPath('/c', '/home/u/my.proj/x_y', 'abc'), '/c/projects/-home-u-my-proj-x-y/abc.jsonl', 'transcript path slug');

    // --- parsing
    let r = parseTranscriptTail(jsonl([
        {type: 'last-prompt', lastPrompt: 'fix the bug'},
        assistant([{type: 'thinking', thinking: ''}, {type: 'tool_use', name: 'Edit', input: {file_path: '/x/app.js'}}],
            {usage: {input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3}}),
    ]), false);
    eq([r.found, r.modelLabel, r.contextTokens, r.lastPrompt, r.current], [true, 'Sonnet 5.5', 6, 'fix the bug',
        {kind: 'tool', tool: 'Edit', detail: 'app.js'}], 'tool call in progress');

    r = parseTranscriptTail(jsonl([
        assistant([{type: 'tool_use', name: 'Bash', input: {command: 'ls'}}]),
        {type: 'user', message: {content: [{type: 'tool_result', content: 'out'}]}},
    ]), false);
    eq(r.current, {kind: 'thinking'}, 'tool result after the call -> thinking');

    r = parseTranscriptTail(jsonl([
        assistant([{type: 'text', text: 'done'}]),
        {type: 'user', message: {content: 'now add tests'}},
    ]), false);
    eq([r.current, r.lastPrompt], [{kind: 'thinking'}, 'now add tests'], 'new prompt after a reply -> thinking, prompt captured');

    r = parseTranscriptTail(jsonl([assistant([{type: 'text', text: 'All done.'}])]), false);
    eq(r.current, {kind: 'text'}, 'reply text');

    r = parseTranscriptTail(jsonl([
        assistant([{type: 'text', text: 'real'}]),
        {type: 'assistant', message: {model: '<synthetic>', content: [{type: 'text', text: 'API error'}]}},
        {type: 'assistant', isSidechain: true, message: {model: 'claude-haiku-5-5', content: [{type: 'tool_use', name: 'Grep', input: {}}]}},
    ]), false);
    eq([r.modelLabel, r.current], ['Sonnet 5.5', {kind: 'text'}], 'synthetic and sidechain records are skipped');

    r = parseTranscriptTail(`ial-line","type":"assistant"}\n${jsonl([{type: 'ai-title', aiTitle: 'my-title'}])}`, true);
    eq([r.found, r.title], [false, 'my-title'], 'partial first line is dropped');

    // --- reader: tail growth, caching, missing file
    const root = GLib.dir_make_tmp('claude-activity-test-XXXXXX');
    const path = `${root}/t.jsonl`;
    const big = {type: 'user', message: {content: [{type: 'tool_result', content: 'x'.repeat(200 * 1024)}]}};
    GLib.file_set_contents(path, jsonl([
        assistant([{type: 'tool_use', name: 'Read', input: {file_path: '/big.txt'}}]),
        big,
    ]));
    const reader = new TranscriptReader();
    r = await reader.read(path);
    eq([r?.found, r?.current], [true, {kind: 'thinking'}], 'reader grows the tail past a 200 KB line');
    const again = await reader.read(path);
    eq(again === r, true, 'unchanged file is served from cache');
    eq(await reader.read(`${root}/missing.jsonl`), null, 'missing transcript -> null');

    const real = ARGV[0];
    if (real && GLib.file_test(real, GLib.FileTest.EXISTS)) {
        const rr = await new TranscriptReader().read(real);
        eq([rr?.found, typeof rr?.modelLabel, typeof rr?.contextTokens], [true, 'string', 'number'],
            `real transcript parses (${rr?.modelLabel}, ${rr?.contextTokens} tokens, current=${JSON.stringify(rr?.current)})`);
    }
    GLib.spawn_command_line_sync(`rm -rf ${root}`);

    // --- status history
    const h = new StatusHistory();
    const model = sessions => ({profiles: [{sessions}]});
    const T = 1_000_000;
    h.update(model([{key: 'a', status: 'busy', statusUpdatedAt: T - 600_000}]), 3_600_000, T);
    eq(h.segments('a', T - 3_600_000, T), [{status: 'busy', start: T - 600_000, end: T}], 'seeded from statusUpdatedAt');
    h.update(model([{key: 'a', status: 'idle', statusUpdatedAt: T + 1000}]), 3_600_000, T + 5000);
    eq(h.segments('a', T - 3_600_000, T + 5000), [
        {status: 'busy', start: T - 600_000, end: T + 1000},
        {status: 'idle', start: T + 1000, end: T + 5000},
    ], 'status change splits at statusUpdatedAt');
    h.update(model([{key: 'a', status: 'idle', statusUpdatedAt: T + 1000}]), 60_000, T + 200_000);
    eq(h.segments('a', T + 140_000, T + 200_000), [{status: 'idle', start: T + 140_000, end: T + 200_000}],
        'old segments pruned, spanning one clipped');
    h.update(model([]), 60_000, T + 300_000);
    eq(h.segments('a', 0, T + 300_000), [], 'ended sessions are forgotten');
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
