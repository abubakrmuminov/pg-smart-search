import * as fs from 'fs';
import * as path from 'path';

function median(nums: number[]): number {
    const s = [...nums].filter(n => typeof n === 'number' && !isNaN(n)).sort((a, b) => a - b);
    if (s.length === 0) return 0;
    const mid = Math.floor(s.length / 2);
    return s.length % 2 !== 0 ? s[mid] : Number(((s[mid - 1] + s[mid]) / 2).toFixed(4));
}

function buildMedianResults() {
    const p1Path = path.resolve('bench/raw/pass1.json');
    const p2Path = path.resolve('bench/raw/pass2.json');
    const p3Path = path.resolve('bench/raw/pass3.json');

    const p1 = JSON.parse(fs.readFileSync(p1Path, 'utf8'));
    const p2 = JSON.parse(fs.readFileSync(p2Path, 'utf8'));
    const p3 = JSON.parse(fs.readFileSync(p3Path, 'utf8'));

    const passes = [p1, p2, p3];
    const concurrencyLevels = p1.concurrencyLevels || [1, 8, 32, 64];

    const medianResult: any = {
        timestamp: p1.timestamp,
        datasetSize: p1.datasetSize,
        durationSec: p1.durationSec,
        warmupSec: p1.warmupSec,
        concurrencyLevels,
        poolMax: p1.poolMax,
        cold: {},
        hot: {},
        slowestFtsCorrected: p1.slowestFtsCorrected,
    };

    for (const c of concurrencyLevels) {
        const cStr = String(c);
        const coldPasses = passes.map(p => p.cold[cStr]).filter(Boolean);

        // Find median throughput index to pick representative structural data
        const rpsList = coldPasses.map(cp => cp.throughput);
        const medRps = median(rpsList);
        // Find pass with rps closest to median
        let bestPassIdx = 0;
        let minDiff = Infinity;
        for (let i = 0; i < coldPasses.length; i++) {
            const diff = Math.abs(coldPasses[i].throughput - medRps);
            if (diff < minDiff) {
                minDiff = diff;
                bestPassIdx = i;
            }
        }
        const repCold = coldPasses[bestPassIdx];

        medianResult.cold[cStr] = {
            ...repCold,
            queriesExecuted: Math.round(median(coldPasses.map(cp => cp.queriesExecuted))),
            avg: Number(median(coldPasses.map(cp => cp.avg)).toFixed(2)),
            p50: Number(median(coldPasses.map(cp => cp.p50)).toFixed(2)),
            p90: Number(median(coldPasses.map(cp => cp.p90)).toFixed(2)),
            p95: Number(median(coldPasses.map(cp => cp.p95)).toFixed(2)),
            p99: Number(median(coldPasses.map(cp => cp.p99)).toFixed(2)),
            throughput: Math.round(medRps),
            cpuMsPerQuery: Number(median(coldPasses.map(cp => cp.cpuMsPerQuery)).toFixed(3)),
            eventLoopDelay: {
                min: Number(median(coldPasses.map(cp => cp.eventLoopDelay?.min ?? 0)).toFixed(2)),
                p50: Number(median(coldPasses.map(cp => cp.eventLoopDelay?.p50 ?? 0)).toFixed(2)),
                p90: Number(median(coldPasses.map(cp => cp.eventLoopDelay?.p90 ?? 0)).toFixed(2)),
                p95: Number(median(coldPasses.map(cp => cp.eventLoopDelay?.p95 ?? 0)).toFixed(2)),
                p99: Number(median(coldPasses.map(cp => cp.eventLoopDelay?.p99 ?? 0)).toFixed(2)),
                max: Number(median(coldPasses.map(cp => cp.eventLoopDelay?.max ?? 0)).toFixed(2)),
                mean: Number(median(coldPasses.map(cp => cp.eventLoopDelay?.mean ?? 0)).toFixed(2)),
                stddev: Number(median(coldPasses.map(cp => cp.eventLoopDelay?.stddev ?? 0)).toFixed(2)),
            },
            dedupHits: Math.round(median(coldPasses.map(cp => cp.dedupHits ?? 0))),
            totalSqlCalls: Math.round(median(coldPasses.map(cp => cp.totalSqlCalls ?? 0))),
            sqlCallsPerSearch: Number(median(coldPasses.map(cp => cp.sqlCallsPerSearch ?? 0)).toFixed(2)),
            dbActivity: repCold.dbActivity ? {
                ...repCold.dbActivity,
                avgActiveBackends: Number(median(coldPasses.map(cp => cp.dbActivity?.avgActiveBackends ?? 0)).toFixed(1)),
                maxActiveBackends: Math.round(median(coldPasses.map(cp => cp.dbActivity?.maxActiveBackends ?? 0))),
            } : undefined,
        };

        const hotPasses = passes.map(p => p.hot?.[cStr]).filter(Boolean);
        if (hotPasses.length > 0) {
            const medHotRps = median(hotPasses.map(hp => hp.throughput));
            let bestHotIdx = 0;
            let minHotDiff = Infinity;
            for (let i = 0; i < hotPasses.length; i++) {
                const diff = Math.abs(hotPasses[i].throughput - medHotRps);
                if (diff < minHotDiff) {
                    minHotDiff = diff;
                    bestHotIdx = i;
                }
            }
            const repHot = hotPasses[bestHotIdx];

            medianResult.hot[cStr] = {
                ...repHot,
                queriesExecuted: Math.round(median(hotPasses.map(hp => hp.queriesExecuted))),
                avg: Number(median(hotPasses.map(hp => hp.avg)).toFixed(3)),
                p50: Number(median(hotPasses.map(hp => hp.p50)).toFixed(3)),
                p90: Number(median(hotPasses.map(hp => hp.p90)).toFixed(3)),
                p95: Number(median(hotPasses.map(hp => hp.p95)).toFixed(3)),
                p99: Number(median(hotPasses.map(hp => hp.p99)).toFixed(3)),
                throughput: Math.round(medHotRps),
                cpuMsPerQuery: Number(median(hotPasses.map(hp => hp.cpuMsPerQuery)).toFixed(3)),
            };
        }
    }

    const outPath = path.resolve('bench/results-3.0.0.json');
    fs.writeFileSync(outPath, JSON.stringify(medianResult, null, 2) + '\n', 'utf8');
    console.log('✅ Successfully wrote 3-pass median to bench/results-3.0.0.json');
}

buildMedianResults();
