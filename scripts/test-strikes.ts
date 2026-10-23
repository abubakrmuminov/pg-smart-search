import { PgAdapter } from '../src/adapters/pg-adapter';
import { TrigramSearchEngine } from '../src/engines/trigram-engine';

async function test() {
    const adapter = new PgAdapter({ host: 'localhost', port: 5433, user: 'bench', password: 'bench', database: 'bench' });
    const engine = new TrigramSearchEngine(adapter, {
        tableName: 'documents',
        searchColumns: ['text'],
        ftsColumn: 'search_vector',
        dictionary: {
            table: 'documents_words',
            deletesTable: 'documents_words_deletes',
            lexemeTable: 'documents_lexemes',
            minNdoc: 2,
            frequentNdocThreshold: 2000,
        }
    });

    // Warmup
    await adapter.warmup(2, 'SELECT 1 FROM documents LIMIT 1');

    for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        const res = await engine.search({ query: 'strikes', limit: 20, skipTotalCount: true });
        const elapsed = performance.now() - t0;
        console.log(`[Run ${i+1}] Results: ${res.data.length}, Path: ${res.metadata?.path}, Elapsed: ${elapsed.toFixed(2)} ms`);
    }
    await adapter.end();
}

test().catch(console.error);
