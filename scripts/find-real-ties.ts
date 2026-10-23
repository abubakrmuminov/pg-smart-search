import { Pool } from 'pg';
import { QueryProcessor } from '../src/core/query-processor';

interface Sample {
    original: string;
    typo: string;
    type: string;
}

function generateTypoEn(word: string, seed: number): { typo: string; type: string } {
    const chars = word.split('');
    const len = chars.length;
    const typeIdx = seed % 4;

    switch (typeIdx) {
        case 0: { // Transposition of adjacent letters
            if (len >= 3) {
                const pos = 1 + (seed % (len - 2));
                const temp = chars[pos];
                chars[pos] = chars[pos + 1];
                chars[pos + 1] = temp;
                return { typo: chars.join(''), type: 'transposition' };
            }
            break;
        }
        case 1: { // Deletion of one letter
            if (len >= 4) {
                const pos = 1 + (seed % (len - 2));
                chars.splice(pos, 1);
                return { typo: chars.join(''), type: 'omission' };
            }
            break;
        }
        case 2: { // Substitution of one letter
            const pos = 1 + (seed % (len - 1));
            const alphabet = 'abcdefghijklmnopqrstuvwxyz';
            const curr = chars[pos];
            let next = alphabet[(seed + 7) % 26];
            if (next === curr) next = alphabet[(seed + 13) % 26];
            chars[pos] = next;
            return { typo: chars.join(''), type: 'substitution' };
        }
        case 3: { // Insertion / doubling of one letter
            const pos = 1 + (seed % (len - 1));
            const alphabet = 'abcdefghijklmnopqrstuvwxyz';
            const extra = seed % 2 === 0 ? chars[pos] : alphabet[(seed + 5) % 26];
            chars.splice(pos, 0, extra);
            return { typo: chars.join(''), type: 'insertion' };
        }
    }
    return { typo: word, type: 'none' };
}

async function main() {
    const pool = new Pool({
        host: 'localhost',
        port: 5433,
        user: 'bench',
        password: 'bench',
        database: 'bench',
    });

    const client = await pool.connect();
    try {
        const allWordsRes = await client.query('SELECT word, ndoc FROM documents_words;');
        const dictMap = new Map<string, number>();
        allWordsRes.rows.forEach(r => dictMap.set(r.word.toLowerCase(), Number(r.ndoc)));

        const sampledWordsRes = await client.query(`
            SELECT word, ndoc
            FROM documents_words
            WHERE length(word) >= 5 AND ndoc >= 5
            ORDER BY md5(word || 'seed2026')
            LIMIT 2500;
        `);

        const validSamples: Sample[] = [];
        let candidateIdx = 0;

        for (const row of sampledWordsRes.rows) {
            if (validSamples.length >= 1000) break;
            const res = generateTypoEn(row.word, candidateIdx++);
            if (res.typo === row.word) continue;
            if (dictMap.has(res.typo.toLowerCase())) continue; // real word
            validSamples.push({
                original: row.word,
                typo: res.typo,
                type: res.type,
            });
        }

        const testSet = validSamples.slice(500, 1000);
        console.log(`Analyzing ${testSet.length} test samples for genuine ties...`);

        let currentThreshold = -1;
        const setThreshold = async (val: number) => {
            if (currentThreshold !== val) {
                await client.query(`SET pg_trgm.similarity_threshold = ${val};`);
                currentThreshold = val;
            }
        };

        const fetchTop30 = async (typo: string) => {
            const threshold = typo.length <= 6 ? 0.2 : 0.3;
            await setThreshold(threshold);
            const sql = `
                SELECT word, ndoc, similarity(word, $1) as sim
                FROM documents_words
                WHERE word % $1 AND abs(length(word) - length($1)) <= 2
                ORDER BY similarity(word, $1) DESC
                LIMIT 30;
            `;
            const res = await client.query(sql, [typo]);
            return res.rows.map(r => ({
                word: r.word,
                ndoc: Number(r.ndoc),
                sim: Number(r.sim),
            }));
        };

        interface GenuineTie {
            typo: string;
            original: string;
            origOsa: number;
            origNdoc: number;
            suggested: string;
            suggOsa: number;
            suggNdoc: number;
            reason: string;
        }

        const genuineTies: GenuineTie[] = [];

        for (const s of testSet) {
            const candidates = await fetchTop30(s.typo);
            const maxOsa = s.typo.length <= 4 ? 1 : 2;
            const filtered = candidates
                .map(c => ({ ...c, osa: QueryProcessor.osaDistance(s.typo, c.word) }))
                .filter(c => c.osa <= maxOsa);

            filtered.sort((a, b) => {
                if (a.osa !== b.osa) return a.osa - b.osa;
                if (b.ndoc !== a.ndoc) return b.ndoc - a.ndoc;
                return b.sim - a.sim;
            });

            const suggested = filtered[0];
            if (!suggested) continue;
            if (suggested.word.toLowerCase() === s.original.toLowerCase()) continue;

            const origOsa = QueryProcessor.osaDistance(s.typo, s.original);
            const origNdoc = dictMap.get(s.original.toLowerCase()) ?? 0;

            // Check if suggested and original have EXACT same OSA distance
            if (suggested.osa === origOsa) {
                const origInFiltered = filtered.find(c => c.word.toLowerCase() === s.original.toLowerCase());
                let reason = '';
                if (!origInFiltered) {
                    reason = `Original not in top-30 GIN candidates (similarity too low)`;
                } else if (suggested.ndoc > origNdoc) {
                    reason = `Suggested has higher ndoc (${suggested.ndoc} > ${origNdoc})`;
                } else if (suggested.ndoc === origNdoc && suggested.sim > origInFiltered.sim) {
                    reason = `Equal ndoc, suggested has higher sim (${suggested.sim.toFixed(3)} > ${origInFiltered.sim.toFixed(3)})`;
                } else {
                    reason = `Equal distance tie`;
                }

                genuineTies.push({
                    typo: s.typo,
                    original: s.original,
                    origOsa,
                    origNdoc,
                    suggested: suggested.word,
                    suggOsa: suggested.osa,
                    suggNdoc: suggested.ndoc,
                    reason,
                });
            }
        }

        console.log(`\nFound ${genuineTies.length} cases with identical OSA distance on test set.`);
        console.log('First 20 genuine ties:');
        console.table(genuineTies.slice(0, 20));
    } finally {
        client.release();
        await pool.end();
    }
}

main().catch(console.error);
