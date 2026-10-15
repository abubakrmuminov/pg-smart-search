const fs = require('fs');
const path = require('path');

function findLatestProfile(dir) {
    const files = fs.readdirSync(dir)
        .filter(f => f.startsWith('CPU.') && f.endsWith('.cpuprofile'))
        .map(f => ({ name: f, time: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.time - a.time);
    return files[0] ? path.join(dir, files[0].name) : null;
}

const profilePath = process.argv[2] || findLatestProfile(process.cwd());
if (!profilePath) {
    console.error('No .cpuprofile found');
    process.exit(1);
}

console.log(`Analyzing: ${profilePath}`);
const data = JSON.parse(fs.readFileSync(profilePath, 'utf8'));

// Build id to node map
const nodeMap = new Map();
for (const n of data.nodes) {
    nodeMap.set(n.id, n);
}

// Calculate self-time using timeDeltas and samples
const selfTimeMap = new Map(); // key -> { name, url, line, col, timeUs, hits }
let totalTimeUs = 0;

if (data.samples && data.timeDeltas && data.samples.length === data.timeDeltas.length) {
    for (let i = 0; i < data.samples.length; i++) {
        const id = data.samples[i];
        const delta = data.timeDeltas[i];
        totalTimeUs += delta;
        const n = nodeMap.get(id);
        if (!n) continue;
        const frame = n.callFrame || {};
        const fnName = frame.functionName || '(anonymous)';
        const url = frame.url ? path.basename(frame.url) : '(native/core)';
        const line = frame.lineNumber !== undefined ? frame.lineNumber + 1 : 0;
        const key = `${fnName} @ ${url}:${line}`;

        if (!selfTimeMap.has(key)) {
            selfTimeMap.set(key, { fnName, url, line, timeUs: 0, hits: 0 });
        }
        const item = selfTimeMap.get(key);
        item.timeUs += delta;
        item.hits += 1;
    }
} else {
    // Fall back to hitCount
    for (const n of data.nodes) {
        if (!n.hitCount) continue;
        const frame = n.callFrame || {};
        const fnName = frame.functionName || '(anonymous)';
        const url = frame.url ? path.basename(frame.url) : '(native/core)';
        const line = frame.lineNumber !== undefined ? frame.lineNumber + 1 : 0;
        const key = `${fnName} @ ${url}:${line}`;

        if (!selfTimeMap.has(key)) {
            selfTimeMap.set(key, { fnName, url, line, timeUs: 0, hits: 0 });
        }
        const item = selfTimeMap.get(key);
        item.hits += n.hitCount;
        item.timeUs += n.hitCount * 1000;
        totalTimeUs += n.hitCount * 1000;
    }
}

const list = Array.from(selfTimeMap.values())
    .map(x => ({
        ...x,
        selfMs: x.timeUs / 1000,
        perc: totalTimeUs > 0 ? (x.timeUs / totalTimeUs) * 100 : 0,
    }))
    .sort((a, b) => b.selfMs - a.selfMs);

console.log(`\nTotal Profile Time: ${(totalTimeUs / 1000).toFixed(1)} ms\n`);
console.log('Rank  Function                              Location                  Self (ms)   Self (%)');
console.log('-----------------------------------------------------------------------------------------');
list.slice(0, 20).forEach((item, idx) => {
    const rank = String(idx + 1).padStart(4);
    const fn = item.fnName.slice(0, 36).padEnd(38);
    const loc = `${item.url}:${item.line}`.slice(0, 24).padEnd(26);
    const ms = item.selfMs.toFixed(1).padStart(9);
    const perc = `${item.perc.toFixed(2)}%`.padStart(9);
    console.log(`${rank}  ${fn}${loc}${ms} ${perc}`);
});
