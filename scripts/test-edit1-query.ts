import { Pool } from 'pg';
import { QueryProcessor } from '../src/core/query-processor';

async function main() {
    const p = new Pool({ host: 'localhost', port: 5433, user: 'bench', password: 'bench', database: 'bench' });
    const v = QueryProcessor.generateEdit1Variants('wrold');
    console.log('Generated', v.length, 'variants for wrold');

    const t0 = performance.now();
    const res = await p.query('SELECT word, ndoc FROM documents_words WHERE word = ANY($1::text[]) AND ndoc >= 2', [v]);
    // Warm runs
    for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const res = await p.query('SELECT word, ndoc FROM documents_words WHERE word = ANY($1::text[]) AND ndoc >= 2', [v]);
        const t1 = performance.now();
        console.log(`Warm run #${i + 1}: ${(t1 - t0).toFixed(2)} ms`);
    }
    await p.end();
}

main().catch(console.error);
