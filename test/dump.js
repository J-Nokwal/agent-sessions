// Run: gjs -m test/dump.js [--all]
// Prints what the extension would show, read from the real profile dirs.

import GLib from 'gi://GLib';
import System from 'system';

import {SessionScanner} from '../extension/scanner.js';
import {formatAge, formatTokens, describeActivity} from '../extension/format.js';

const includeBackground = ARGV.includes('--all');
const glyph = {busy: '●', waiting: '⚠', idle: '○'};

const loop = new GLib.MainLoop(null, false);
const scanner = new SessionScanner({includeBackground});
let exitCode = 0;

const quota = (name, w) => (w ? `${name} ${Math.round(w.pct)}%${w.resetsAt ? ` (resets in ${formatAge(w.resetsAt - Date.now())})` : ''}` : null);

scanner.scanNow().then(model => {
    const {busy, waiting, idle} = model.counts;
    print(`panel: ● ${busy}  ⚠ ${waiting}  ○ ${idle}   (total ${model.total}, cswap ${model.cswapInstalled ? 'installed' : 'not installed'})`);
    for (const p of model.profiles) {
        const u = p.usage;
        const q = u ? [quota('5h', u.fiveHour), quota('7d', u.sevenDay)].filter(Boolean).join('  ') +
            `  [${u.source}, ${formatAge(Date.now() - u.fetchedAt)} old]` : 'no quota data';
        print(`── ${p.label}   ${q}`);
        for (const s of p.sessions) {
            const a = s.activity;
            print(`   ${glyph[s.status]} ${s.name}  pid=${s.pid} ${s.entrypoint} ${s.kind}  ${s.cwd}`);
            print(`       ${describeActivity(s)}`);
            if (a?.modelLabel || a?.contextTokens)
                print(`       ${a.modelLabel ?? '?'} · ${formatTokens(a.contextTokens)} context`);
        }
    }
}).catch(e => {
    printerr(`${e}\n${e.stack}`);
    exitCode = 1;
}).finally(() => {
    scanner.destroy();
    loop.quit();
});
loop.run();
System.exit(exitCode);
