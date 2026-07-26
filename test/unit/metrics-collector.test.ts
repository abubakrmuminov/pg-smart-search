import { MetricsCollector } from '../../src/core/metrics-collector';

describe('MetricsCollector — cacheHitRate (#B8)', () => {
    it('never exceeds 1.0 even with many more cache hits than searches', () => {
        const metrics = new MetricsCollector();
        metrics.recordSearch('LITE'); // 1 real search (cache miss path)
        metrics.recordCacheMiss();
        for (let i = 0; i < 1000; i++) {
            metrics.recordCacheHit(); // cache hits never call recordSearch()
        }

        const summary = metrics.getSummary();
        expect(summary.cacheHitRate).toBeLessThanOrEqual(1);
        expect(summary.cacheHitRate).toBeCloseTo(1000 / 1001, 2);
    });

    it('returns 0 when there is no cache activity', () => {
        const metrics = new MetricsCollector();
        expect(metrics.getSummary().cacheHitRate).toBe(0);
    });

    it('computes correct ratio for a mix of hits and misses', () => {
        const metrics = new MetricsCollector();
        metrics.recordCacheHit();
        metrics.recordCacheHit();
        metrics.recordCacheHit();
        metrics.recordCacheMiss();
        expect(metrics.getSummary().cacheHitRate).toBe(0.75);
    });
});
