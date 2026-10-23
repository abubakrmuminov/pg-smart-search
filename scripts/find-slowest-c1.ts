import { PgAdapter } from '../src/adapters/pg-adapter';
import { TrigramSearchEngine, SearchTier } from '../src/engines/trigram-engine';
import { performance } from 'perf_hooks';
import * as fs from 'fs';

async function main() {
    console.log('Finding top-3 distinct slowest FTS corrected queries at C=1...');

    const adapter = new PgAdapter({
        host: process.env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT) || 5433,
        user: process.env.PG_USER || 'bench',
        password: process.env.PG_PASSWORD || 'bench',
        database: process.env.PG_DATABASE || 'bench',
        max: 10,
    });

    const engine = new TrigramSearchEngine(adapter, {
        tableName: 'documents',
        searchColumns: ['text'],
        idColumn: 'id',
        ftsColumn: 'search_vector',
        tier: SearchTier.STANDARD,
        defaultTTL: 0,
        missTTL: 0,
        dictionary: {
            table: 'documents_words',
            deletesTable: 'documents_words_deletes',
            lexemeTable: 'documents_lexemes',
            frequentNdocThreshold: 3000,
        },
    });

    await adapter.warmup(5);

    // Get 300 realistic words with typos
    const wordRows = await adapter.query<{ word: string; ndoc: number }>(
        "SELECT word, ndoc FROM documents_words WHERE length(word) >= 5 AND ndoc >= 5 ORDER BY md5(word || 'c1') LIMIT 300;"
    );

    const typoQueries: { q: string; original: string }[] = wordRows.map((r, i) => {
        const w = r.word;
        // Introduce typo
        let q = w;
        if (w.length >= 5) {
            const pos = 1 + (i % (w.length - 2));
            q = w.slice(0, pos) + w[pos + 1] + w[pos] + w.slice(pos + 2); // swap
        }
        return { q, original: w };
    });

    interface MeasuredQuery {
        query: string;
        correctedQuery: string;
        path: string;
        totalMs: number;
        ftsCorrectedMs: number;
        minNdoc: number;
        routing: string;
    }

    const measured: MeasuredQuery[] = [];
    const seenQueries = new Set<string>();

    for (const item of typoQueries) {
        if (seenQueries.has(item.q)) continue;
        seenQueries.add(item.q);

        const t0 = performance.now();
        const res = await engine.search({
            query: item.q,
            limit: 20,
            skipTotalCount: true,
        });
        const elapsed = performance.now() - t0;

        if (res.metadata?.path === 'dictionary_fuzzy' && res.metadata.correctedQuery) {
            measured.push({
                query: item.q,
                correctedQuery: res.metadata.correctedQuery as string,
                path: res.metadata.path as string,
                totalMs: elapsed,
                ftsCorrectedMs: (res.metadata.timings as any)?.fts_corrected_ms ?? elapsed,
                minNdoc: Number(res.metadata.minNdoc || 0),
                routing: (res.metadata.correctedOrderBy as string) || 'relevance',
            });
        }
    }

    // Sort strictly descending by total latency
    measured.sort((a, b) => b.totalMs - a.totalMs);

    // Deduplicate by correctedQuery
    const distinctTop: MeasuredQuery[] = [];
    const seenCorrected = new Set<string>();
    for (const m of measured) {
        if (!seenCorrected.has(m.correctedQuery)) {
            seenCorrected.add(m.correctedQuery);
            distinctTop.push(m);
        }
        if (distinctTop.length >= 3) break;
    }

    const logLines: string[] = [
        '='.repeat(80),
        'TOP-3 DISTINCT SLOWEST FTS CORRECTED QUERIES (C=1 COLD)',
        `Captured: ${new Date().toISOString()}`,
        '='.repeat(80),
    ];

    for (let i = 0; i < distinctTop.length; i++) {
        const item = distinctTop[i];
        logLines.push(`\n[Rank ${i + 1}] Query: "${item.query}" -> Corrected: "${item.correctedQuery}"`);
        logLines.push(`  Total Latency: ${item.totalMs.toFixed(2)} ms | fts_corrected: ${item.ftsCorrectedMs.toFixed(2)} ms`);
        logLines.push(`  Routing Branch: ${item.routing} | Corrected Lexeme ndoc: ${item.minNdoc}`);

        // Run EXPLAIN (ANALYZE, BUFFERS) for the corrected FTS query
        const orderClause = item.routing === 'recency_pk'
            ? '"id" DESC'
            : (item.routing === 'recency' ? '("id" + 0) DESC' : 'ts_rank("search_vector", websearch_to_tsquery(\'english\', $1), 32) DESC');

        const explainSql = `EXPLAIN (ANALYZE, BUFFERS) SELECT *, 1.0 as relevance FROM "documents" WHERE "search_vector" @@ websearch_to_tsquery('english', $1) ORDER BY ${orderClause} LIMIT 20;`;
        const explainRes = await adapter.query<{ 'QUERY PLAN': string }>(explainSql, [item.correctedQuery]);

        logLines.push('  EXPLAIN (ANALYZE, BUFFERS):');
        for (const r of explainRes) {
            logLines.push(`    ${r['QUERY PLAN']}`);
        }
    }

    logLines.push('\n' + '='.repeat(80));

    fs.writeFileSync('bench/raw/explain_slowest_c1.log', logLines.join('\n') + '\n', 'utf-8');
    console.log(logLines.join('\n'));
    console.log('\nSaved to bench/raw/explain_slowest_c1.log');

    process.exit(0);
}

main().catch(console.error);
