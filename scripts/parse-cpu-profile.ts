import fs from 'fs';
import path from 'path';

interface ProfileNode {
    id: number;
    callFrame: {
        functionName: string;
        scriptId: string;
        url: string;
        lineNumber: number;
        columnNumber: number;
    };
    hitCount?: number;
    children?: number[];
}

interface CpuProfile {
    nodes: ProfileNode[];
    startTime: number;
    endTime: number;
    samples: number[];
    timeDeltas: number[];
}

function parseProfile(profilePath: string, outputPath: string) {
    if (!fs.existsSync(profilePath)) {
        console.error(`Profile not found: ${profilePath}`);
        return;
    }

    const raw = fs.readFileSync(profilePath, 'utf-8');
    const profile: CpuProfile = JSON.parse(raw);

    const nodeMap = new Map<number, ProfileNode>();
    for (const node of profile.nodes) {
        nodeMap.set(node.id, node);
    }

    // Build parent map to compute total time
    const parentMap = new Map<number, number>();
    for (const node of profile.nodes) {
        if (node.children) {
            for (const childId of node.children) {
                parentMap.set(childId, node.id);
            }
        }
    }

    // Aggregate self time per node using timeDeltas
    const nodeSelfTimeUs = new Map<number, number>();
    let totalDurationUs = 0;

    for (let i = 0; i < profile.samples.length; i++) {
        const nodeId = profile.samples[i];
        const deltaUs = profile.timeDeltas[i] || 0;
        totalDurationUs += deltaUs;
        nodeSelfTimeUs.set(nodeId, (nodeSelfTimeUs.get(nodeId) || 0) + deltaUs);
    }

    // Compute total time (self + children)
    // For each sample, all its ancestors were also on stack
    const nodeTotalTimeUs = new Map<number, number>();
    for (let i = 0; i < profile.samples.length; i++) {
        const deltaUs = profile.timeDeltas[i] || 0;
        let curr: number | undefined = profile.samples[i];
        const visitedInSample = new Set<number>();
        while (curr !== undefined) {
            if (!visitedInSample.has(curr)) {
                visitedInSample.add(curr);
                nodeTotalTimeUs.set(curr, (nodeTotalTimeUs.get(curr) || 0) + deltaUs);
            }
            curr = parentMap.get(curr);
        }
    }

    // Aggregate by function signature: functionName (url:line:col)
    interface FuncStats {
        name: string;
        location: string;
        selfMs: number;
        totalMs: number;
    }

    const funcMap = new Map<string, FuncStats>();

    for (const [nodeId, selfUs] of nodeSelfTimeUs.entries()) {
        const node = nodeMap.get(nodeId);
        if (!node) continue;
        const name = node.callFrame.functionName || '(anonymous)';
        let url = node.callFrame.url || '';
        if (url.includes('node_modules')) {
            url = 'node_modules/' + url.split('node_modules/').pop();
        } else if (url.includes('pg-smart-search')) {
            url = url.split('pg-smart-search/').pop() || url;
        }
        const loc = url ? `${url}:${node.callFrame.lineNumber}` : '';
        const key = `${name}#${loc}`;

        if (!funcMap.has(key)) {
            funcMap.set(key, { name, location: loc, selfMs: 0, totalMs: 0 });
        }
        funcMap.get(key)!.selfMs += selfUs / 1000;
    }

    for (const [nodeId, totalUs] of nodeTotalTimeUs.entries()) {
        const node = nodeMap.get(nodeId);
        if (!node) continue;
        const name = node.callFrame.functionName || '(anonymous)';
        let url = node.callFrame.url || '';
        if (url.includes('node_modules')) {
            url = 'node_modules/' + url.split('node_modules/').pop();
        } else if (url.includes('pg-smart-search')) {
            url = url.split('pg-smart-search/').pop() || url;
        }
        const loc = url ? `${url}:${node.callFrame.lineNumber}` : '';
        const key = `${name}#${loc}`;

        if (funcMap.has(key)) {
            funcMap.get(key)!.totalMs += totalUs / 1000;
        }
    }

    const allFuncs = Array.from(funcMap.values());
    const totalDurationMs = totalDurationUs / 1000;

    const idleItem = allFuncs.find(f => f.name === '(idle)');
    const idleMs = idleItem ? idleItem.selfMs : 0;
    const idlePct = (idleMs / totalDurationMs) * 100;
    const activeDurationMs = totalDurationMs - idleMs;

    let out = `=== V8 CPU Profile Analysis: C=64 Cold Phase (Container Execution) ===\n`;
    out += `File: ${profilePath}\n`;
    out += `Total Profile Duration: ${totalDurationMs.toFixed(2)} ms\n`;
    out += `(idle) Time: ${idleMs.toFixed(2)} ms (${idlePct.toFixed(2)}%)\n`;
    out += `Active CPU Time: ${activeDurationMs.toFixed(2)} ms (${(100 - idlePct).toFixed(2)}%)\n\n`;

    // Top-30 by Self Time
    allFuncs.sort((a, b) => b.selfMs - a.selfMs);
    out += `========================================================================================\n`;
    out += `TOP 30 FUNCTIONS BY SELF TIME (Active CPU work directly in function)\n`;
    out += `========================================================================================\n`;
    out += `Rank`.padEnd(6) + `Function`.padEnd(35) + `Self(ms)`.padStart(12) + `%CPU`.padStart(9) + `%Total`.padStart(9) + `  Location\n`;
    out += `-`.repeat(105) + `\n`;

    for (let i = 0; i < Math.min(30, allFuncs.length); i++) {
        const f = allFuncs[i];
        const pctCpu = activeDurationMs > 0 ? (f.selfMs / activeDurationMs) * 100 : 0;
        const pctTotal = (f.selfMs / totalDurationMs) * 100;
        out += `${String(i + 1).padEnd(6)}${f.name.slice(0, 34).padEnd(35)}${f.selfMs.toFixed(2).padStart(12)}${pctCpu.toFixed(2).padStart(8)}%${pctTotal.toFixed(2).padStart(8)}%  ${f.location}\n`;
    }

    // Top-30 by Total Time
    allFuncs.sort((a, b) => b.totalMs - a.totalMs);
    out += `\n========================================================================================\n`;
    out += `TOP 30 FUNCTIONS BY TOTAL TIME (Function execution including all callees)\n`;
    out += `========================================================================================\n`;
    out += `Rank`.padEnd(6) + `Function`.padEnd(35) + `Total(ms)`.padStart(12) + `%Active`.padStart(9) + `  Location\n`;
    out += `-`.repeat(95) + `\n`;

    for (let i = 0; i < Math.min(30, allFuncs.length); i++) {
        const f = allFuncs[i];
        const pctActive = activeDurationMs > 0 ? (f.totalMs / activeDurationMs) * 100 : 0;
        out += `${String(i + 1).padEnd(6)}${f.name.slice(0, 34).padEnd(35)}${f.totalMs.toFixed(2).padStart(12)}${pctActive.toFixed(2).padStart(8)}%  ${f.location}\n`;
    }

    fs.writeFileSync(outputPath, out);
    console.log(out);
    console.log(`Saved analysis to: ${outputPath}`);
}

const inputProfile = process.argv[2] || path.resolve(__dirname, '../bench/raw/c64_cold_container.cpuprofile');
const outputLog = process.argv[3] || path.resolve(__dirname, '../bench/raw/cpu_profile_top30.log');
parseProfile(inputProfile, outputLog);
