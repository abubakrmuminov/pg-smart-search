import { Pool } from 'pg';
import { QueryProcessor } from '../src/core/query-processor';

async function main() {
    const p = new Pool({ host: 'localhost', port: 5433, user: 'bench', password: 'bench', database: 'bench' });
    const tokens = ['wrold', 'gogue'];
    const editsObj: Record<string, string[]> = {};
    for (const tok of tokens) {
        editsObj[tok] = QueryProcessor.generateEdit1Variants(tok);
    }

    const sql = `
        SELECT 
            t.ord, 
            t.tok, 
            exact.word AS exact_word, 
            c.candidates
        FROM unnest($1::text[]) WITH ORDINALITY AS t(tok, ord)
        LEFT JOIN LATERAL (
            SELECT w.word FROM documents_words w
            WHERE w.word = t.tok
            LIMIT 1
        ) exact ON true
        LEFT JOIN LATERAL (
            SELECT json_agg(json_build_object('word', w.word, 'ndoc', w.ndoc, 'sim', w.sim)) AS candidates
            FROM (
                (
                    SELECT w2.word, w2.ndoc, similarity(w2.word, t.tok) AS sim
                    FROM documents_words w2
                    WHERE exact.word IS NULL
                      AND length(t.tok) >= 3
                      AND w2.word % t.tok
                      AND w2.ndoc >= $2
                      AND abs(length(w2.word) - length(t.tok)) <= 2
                    ORDER BY similarity(w2.word, t.tok) DESC
                    LIMIT 30
                )
                UNION
                (
                    SELECT w3.word, w3.ndoc, similarity(w3.word, t.tok) AS sim
                    FROM documents_words w3
                    WHERE exact.word IS NULL
                      AND ($3::jsonb ? t.tok)
                      AND w3.word IN (SELECT jsonb_array_elements_text($3::jsonb->t.tok))
                      AND w3.ndoc >= $2
                )
            ) w
        ) c ON exact.word IS NULL
        ORDER BY t.ord;
    `;

    // Warmup
    await p.query(sql, [tokens, 2, JSON.stringify(editsObj)]);

    const t0 = performance.now();
    const res = await p.query(sql, [tokens, 2, JSON.stringify(editsObj)]);
    const elapsed = performance.now() - t0;

    console.log(`Query for [${tokens.join(', ')}] executed in ${elapsed.toFixed(2)} ms`);
    for (const r of res.rows) {
        console.log(`\nToken: "${r.tok}" (exact: ${r.exact_word}) - Candidates count: ${r.candidates?.length ?? 0}`);
        const cands = (r.candidates || []).map((c: any) => ({
            word: c.word,
            ndoc: Number(c.ndoc),
            sim: Number(Number(c.sim).toFixed(3)),
            osa: QueryProcessor.osaDistance(r.tok, c.word),
        }));
        cands.sort((a: any, b: any) => {
            if (a.osa !== b.osa) return a.osa - b.osa;
            if (b.ndoc !== a.ndoc) return b.ndoc - a.ndoc;
            return b.sim - a.sim;
        });
        console.log(`Top candidate after OSA rerank:`, cands[0]);
    }
    await p.end();
}

main().catch(console.error);
