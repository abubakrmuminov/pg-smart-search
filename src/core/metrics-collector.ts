/**
 * Production-ready Metrics Collector for pg-smart-search.
 * Tracks performance, cache hits/misses, and provider health.
 * Uses a ring buffer for O(1) latency recording.
 */

const LATENCY_BUFFER_SIZE = 1000;

export class MetricsCollector {
    private totalSearches = 0;
    private cacheHits = 0;
    private cacheMisses = 0;
    private dedupHits = 0;
    private providerErrors = 0;
    private searchErrors = 0;
    private strategyUsage: Record<string, number> = {};

    // Ring buffer for O(1) insert instead of O(n) Array.shift()
    private latencyBuffer = new Float64Array(LATENCY_BUFFER_SIZE);
    private latencyIdx = 0;
    private latencyCount = 0;

    /** Record a search start */
    recordSearch(strategy: string) {
        this.totalSearches++;
        this.strategyUsage[strategy] = (this.strategyUsage[strategy] || 0) + 1;
    }

    /** Record cache hit */
    recordCacheHit() {
        this.cacheHits++;
    }

    /** Record cache miss */
    recordCacheMiss() {
        this.cacheMisses++;
    }

    /** Record in-flight request deduplication hit */
    recordDedupHit() {
        this.dedupHits++;
    }

    getDedupHits(): number {
        return this.dedupHits;
    }

    resetDedupHits(): void {
        this.dedupHits = 0;
    }

    /** Record database query latency — O(1) via ring buffer */
    recordDbLatency(ms: number) {
        this.latencyBuffer[this.latencyIdx % LATENCY_BUFFER_SIZE] = ms;
        this.latencyIdx++;
        if (this.latencyCount < LATENCY_BUFFER_SIZE) this.latencyCount++;
    }

    /** Record external provider error (OpenAI/Gemini) */
    recordProviderError() {
        this.providerErrors++;
    }

    /**
     * Record any failed search (DB error, validation, etc.), regardless of cause.
     * Distinct from recordProviderError, which is specifically for VECTOR tier
     * embedding-provider failures (#B9) -- previously every search failure was
     * miscounted as a provider error.
     */
    recordSearchError() {
        this.searchErrors++;
    }

    /** Get summary of all metrics */
    getSummary() {
        const latencies: number[] = [];
        let sum = 0;

        if (this.latencyCount < LATENCY_BUFFER_SIZE) {
            // Buffer haven't wrapped around yet
            for (let i = 0; i < this.latencyCount; i++) {
                const val = this.latencyBuffer[i];
                latencies.push(val);
                sum += val;
            }
        } else {
            // Buffer has wrapped around, start from the oldest (current latencyIdx % SIZE)
            for (let i = 0; i < LATENCY_BUFFER_SIZE; i++) {
                const val = this.latencyBuffer[(this.latencyIdx + i) % LATENCY_BUFFER_SIZE];
                latencies.push(val);
                sum += val;
            }
        }

        const avgLatency = this.latencyCount > 0 ? sum / this.latencyCount : 0;

        return {
            totalSearches: this.totalSearches,
            cacheHits: this.cacheHits,
            cacheMisses: this.cacheMisses,
            dedupHits: this.dedupHits,
            dbLatencies: latencies,
            providerErrors: this.providerErrors,
            searchErrors: this.searchErrors,
            strategyUsage: this.strategyUsage,
            avgDbLatencyMs: Math.round(avgLatency * 100) / 100,
            cacheHitRate: (this.cacheHits + this.cacheMisses) > 0
                ? Math.round((this.cacheHits / (this.cacheHits + this.cacheMisses)) * 100) / 100
                : 0,
        };
    }

    /** Reset all metrics */
    reset() {
        this.totalSearches = 0;
        this.cacheHits = 0;
        this.cacheMisses = 0;
        this.dedupHits = 0;
        this.providerErrors = 0;
        this.searchErrors = 0;
        this.strategyUsage = {};
        this.latencyBuffer = new Float64Array(LATENCY_BUFFER_SIZE);
        this.latencyIdx = 0;
        this.latencyCount = 0;
    }
}
