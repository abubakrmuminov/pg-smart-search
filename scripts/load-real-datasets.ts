import fs from 'fs';
import readline from 'readline';
import https from 'https';
import http from 'http';
import zlib from 'zlib';
import path from 'path';
import { Pool } from 'pg';

const EN_URL = 'https://huggingface.co/datasets/rajistics/million-headlines/resolve/main/abcnews-date-text_train.csv';
const RU_URL = 'https://github.com/yutkin/Lenta.Ru-News-Dataset/releases/download/v1.0/lenta-ru-news.csv.gz';

function followRedirects(url: string, cb: (res: http.IncomingMessage) => void) {
    const client = url.startsWith('https') ? https : http;
    client.get(url, res => {
        if (res.statusCode && [301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
            followRedirects(res.headers.location, cb);
        } else {
            cb(res);
        }
    }).on('error', err => {
        console.error(`Request error for ${url}:`, err);
    });
}

function escapeCsvField(text: string): string {
    return '"' + text.replace(/"/g, '""').replace(/[\r\n]+/g, ' ') + '"';
}

async function downloadEnglishHeadlines(targetFile: string, maxRows = 1000000): Promise<number> {
    console.log(`\n📥 [1/4] Downloading "A Million News Headlines" (Kaggle/ABC News) -> ${targetFile}...`);
    return new Promise((resolve, reject) => {
        const out = fs.createWriteStream(targetFile);
        out.write('id,text,source\n');

        let count = 0;
        let isFirstLine = true;

        followRedirects(EN_URL, res => {
            const rl = readline.createInterface({ input: res, crlfDelay: Infinity });

            rl.on('line', line => {
                if (isFirstLine) {
                    isFirstLine = false; // skip publish_date,headline_text
                    return;
                }
                if (count >= maxRows) {
                    rl.close();
                    return;
                }
                const commaIdx = line.indexOf(',');
                if (commaIdx === -1) return;
                const headline = line.slice(commaIdx + 1).trim();
                if (!headline) return;

                count++;
                out.write(`${count},${escapeCsvField(headline)},ABC News\n`);

                if (count % 200000 === 0) {
                    console.log(`   Fetched ${count.toLocaleString()} EN headlines...`);
                }
            });

            rl.on('close', () => {
                out.end(() => {
                    console.log(`✅ Finished writing ${count.toLocaleString()} EN headlines to ${targetFile}.`);
                    resolve(count);
                });
            });

            res.on('error', reject);
        });
    });
}

async function downloadLentaHeadlines(targetFile: string, maxRows = 500000): Promise<number> {
    console.log(`\n📥 [2/4] Downloading Lenta.ru News Dataset (RU) -> ${targetFile}...`);
    return new Promise((resolve, reject) => {
        const out = fs.createWriteStream(targetFile);
        out.write('id,text,source\n');

        let count = 0;
        let isFirstLine = true;

        followRedirects(RU_URL, res => {
            const gunzip = zlib.createGunzip();
            res.pipe(gunzip);

            const rl = readline.createInterface({ input: gunzip, crlfDelay: Infinity });

            rl.on('line', line => {
                if (isFirstLine) {
                    isFirstLine = false; // skip url,title,text,topic,tags
                    return;
                }
                if (count >= maxRows) {
                    rl.close();
                    res.destroy();
                    return;
                }
                // Format: url,title,text...
                // url has no commas, title is between 1st comma and 2nd comma or quotes
                const firstComma = line.indexOf(',');
                if (firstComma === -1) return;
                let remainder = line.slice(firstComma + 1);

                let title = '';
                if (remainder.startsWith('"')) {
                    // quoted title
                    const closingQuote = remainder.indexOf('"', 1);
                    if (closingQuote !== -1) {
                        title = remainder.slice(1, closingQuote);
                    }
                } else {
                    const secondComma = remainder.indexOf(',');
                    title = secondComma !== -1 ? remainder.slice(0, secondComma) : remainder;
                }
                title = title.trim();
                if (!title || title.length < 5) return;

                count++;
                out.write(`${count},${escapeCsvField(title)},Lenta.ru\n`);

                if (count % 100000 === 0) {
                    console.log(`   Fetched ${count.toLocaleString()} RU headlines...`);
                }
            });

            rl.on('close', () => {
                out.end(() => {
                    console.log(`✅ Finished writing ${count.toLocaleString()} RU headlines to ${targetFile}.`);
                    resolve(count);
                });
            });

            gunzip.on('error', reject);
            res.on('error', reject);
        });
    });
}

async function main() {
    const dataDir = path.resolve('data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

    const enPath = path.join(dataDir, 'headlines_en.csv');
    const ruPath = path.join(dataDir, 'headlines_ru.csv');

    // Step 1: Download datasets
    const enCount = await downloadEnglishHeadlines(enPath, 1000000);
    const ruCount = await downloadLentaHeadlines(ruPath, 500000);

    console.log('\n📊 Datasets downloaded:');
    console.log(`   EN: ${enCount.toLocaleString()} rows (${(fs.statSync(enPath).size / 1024 / 1024).toFixed(1)} MB)`);
    console.log(`   RU: ${ruCount.toLocaleString()} rows (${(fs.statSync(ruPath).size / 1024 / 1024).toFixed(1)} MB)`);
}

main().catch(console.error);
