export class ThresholdCalculator {
    /**
     * The most permissive value this calculator ever returns (30+ char queries). The
     * session-level `pg_trgm.word_similarity_threshold` GUC must be set at least this low
     * (see PgAdapter) so the `<%` operator's index-accelerated candidate pre-filter never
     * excludes rows that a dynamic per-query threshold computed here would otherwise want
     * to keep -- the exact threshold is then enforced as a bind-parameter re-check (#D1).
     */
    static readonly MIN_THRESHOLD = 0.3;

    /**
     * Calculate dynamic similarity threshold based on query length and word count.
     * Optimized for word_similarity (substring matching) which generally produces higher scores
     * than full string similarity.
     */
    static calculate(query: string): number {
        const length = query.length;
        const wordCount = query.split(/\s+/).length;

        // Very short queries (< 5 chars) - need very high precision to avoid noise
        if (length < 5 && wordCount === 1) {
            return 0.8;
        }

        // 5 chars exactly - balanced for partial matches
        if (length === 5 && wordCount === 1) {
            return 0.7;
        }

        // 6-9 chars - balanced for typos
        if (length < 10 && wordCount === 1) {
            return 0.5;
        }

        // Medium queries (10-29 chars)
        if (length < 30) {
            return 0.4;
        }

        // Long queries (30+ chars) - allow more flexibility for typos/omissions
        return this.MIN_THRESHOLD;
    }
}
