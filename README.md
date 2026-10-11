# pg-smart-search 🚀

A high-performance Search SDK for PostgreSQL that provides speed and relevance comparable to specialized search engines for most use cases, while maintaining 100% database sovereignty.

## 🌟 Key Features

- 🏎️ **Parallel Search Strategy**: Runs FTS and Trigram searches concurrently (hedged, not raced blindly) and returns as soon as one branch finds results.
- 🧟 **Zombie Query Prevention**: Automatically cancels the losing background query via `AbortSignal` as soon as a winner is found.
- ⚡ **Turbo Mode (AOT)**: Support for stored generated columns (`tsvector`) for lightning-fast linguistic search.
- 🧠 **Smart Hybrid Fallback**: FTS/ILIKE -> Trigram Fuzzy -> Keyboard Layout Correction -> ISO 9 Transliteration (the last two only trigger when `language: 'ru'` is passed).
- 🗄️ **Professional Caching**: Built-in Memory and Redis providers with configurable TTL.
- 🏆 **Ranking & Relevance**: Native PostgreSQL ranking via `ts_rank` (FTS tier) and `word_similarity` (Trigram tiers).
- 🤖 **Semantic Vector Search**: Integrated support for OpenAI and Google Gemini embeddings via `pgvector`.
- 🛡️ **Enterprise Security (v1.1+)**: Parameterized queries, strict `SqlSanitizer` whitelist for identifiers, and injection-safe filter keys.
- 🏥 **Reliability System**: Built-in `health()` checks, OOM protections (`MAX_ROWS`), **in-flight request deduplication** (reference-counted, so concurrent identical searches share one query instead of each hitting the DB), and **intelligent rate-limiting queues** (p-queue) for AI APIs.
- ⏱️ **True Zero-Freeze Networking**: Native `AbortController` propagation ensures timeouts (10s) actually kill underlying fetch requests.
- 🛂 **ISO 9 Compliance**: Standardized Cyrillic-to-Latin transliteration for cross-language search reliability.
- ⏭️ **Keyset Pagination**: `cursor`-based pagination for the id-ordered STANDARD/LITE path. Not available on relevance-sorted searches (ADVANCED/VECTOR/fuzzy fallback) — those throw `UnsupportedCursorError` since a relevance ordering can't be paginated with `WHERE id > cursor`; use `page`/`limit` there instead.
- 🚀 **CLI Migration Suite**: Automated interactive database setup and index migration tool.
- 📊 **Monitoring & Metrics**: Real-time tracking via `engine.metrics.getSummary()` — `cacheHitRate`, `avgDbLatencyMs`, `providerErrors` (AI embedding failures), `searchErrors` (all other failures).

## 🚀 Performance Benchmarks

Measured with `npm run bench:real` against a local PostgreSQL 16 instance —
**1,000,000 rows** (`hadiths`), GIN (FTS) + GIN (Trigram) indexes.

### Cold Search (no cache, categorized queries across 1M rows)

| Concurrency | Avg Latency | p50 Latency | p95 Latency | p99 Latency | Cold Throughput |
| :---------- | :---------- | :---------- | :---------- | :---------- | :-------------- |
| 1 worker    | 40.7 ms     | 20.4 ms     | 149.3 ms    | 338.4 ms    | 25 req/s        |
| 8 workers   | 40.9 ms     | 30.7 ms     | 92.7 ms     | 189.5 ms    | 190 req/s       |
| 32 workers  | 227.7 ms    | 188.1 ms    | 587.3 ms    | 1 061.3 ms  | 127 req/s       |
| 64 workers  | 264.8 ms    | 208.3 ms    | 749.8 ms    | 1 156.0 ms  | 194 req/s       |

> **Hardware Context & Pool Protection**: Under 64 parallel workers on a 12-core host,
> database connection saturation is actively managed by `maxFuzzyConcurrency` (semaphore),
> gracefully falling back with `fuzzy_skipped` rather than starving the pool.
> Primary key backward scan hazards are eliminated via `(id + 0) DESC` ordering.

### Hot Search (in-memory cache, zero DB I/O)

| Concurrency | Avg Latency | p50 Latency | p95 Latency | p99 Latency | Hot Throughput |
| :---------- | :---------- | :---------- | :---------- | :---------- | :------------- |
| 1 worker    | 4.02 ms     | 0.17 ms     | 15.3 ms     | 19.9 ms     | 249 req/s      |
| 8 workers   | 11.32 ms    | 0.27 ms     | 48.3 ms     | 59.7 ms     | 689 req/s      |
| 32 workers  | 46.15 ms    | 1.62 ms     | 216.8 ms    | 442.7 ms    | 632 req/s      |
| 64 workers  | 50.82 ms    | 2.59 ms     | 220.9 ms    | 241.4 ms    | 1 056 req/s    |

\*Full run details and path diagnostics are stored in [`bench/baseline-1.4.1.json`](./bench/baseline-1.4.1.json).

## 📊 Search Tiers Comparison

| Tier         | Dataset Size | Engine Features                  | Indices Required        |
| :----------- | :----------- | :-------------------------------- | :----------------------- |
| **LITE**     | < 100k       | Basic `ILIKE`                     | None                     |
| **STANDARD** | 100k - 1M    | Trigrams + FTS (deterministic routing) | GIN (FTS) + GIN (Trigram) |
| **ADVANCED** | > 1M         | `word_similarity` ranking         | GIN Trigram (`pg_trgm`) |
| **VECTOR**   | Semantic     | OpenAI/Gemini                     | `pgvector` (HNSW)        |

Note: ADVANCED still computes and sorts `word_similarity` in memory for every row that survives the `WHERE` filter.

## 🛠️ Quick Start

### 1. Zero-Downtime Dictionary Creation (v3.0+)

Build an unstemmed word dictionary table for high-precision typo corrections:

```bash
npx pg-smart-search dict:create --table hadiths --column text --output hadiths_words
```

### 2. Basic Usage

```typescript
import { TrigramSearchEngine, MemoryCacheProvider } from "pg-smart-search";

const engine = new TrigramSearchEngine(adapter, {
  tableName: "hadiths",
  searchColumns: ["text", "title"],
  ftsColumn: "search_vector", // Enabled via Turbo Mode
  cacheProvider: new MemoryCacheProvider(),
  dictionary: {
    table: "hadiths_words",
    threshold: 0.3,
    minNdoc: 2,
  },
});

// FTS search with automatic frequency-based order routing
const results = await engine.search({
  query: "knowledge actions",
  orderBy: "auto", // 'relevance' (ts_rank), 'recency' ((id + 0) DESC), or 'auto'
});

// Typo correction via Dictionary + OSA Reranking
const corrected = await engine.search({
  query: "knwoledge actinos",
});
// corrected.metadata.path === 'dictionary_fuzzy'
// corrected.metadata.correctedFrom === 'knwoledge actinos'
```

### 3. FTS Ordering Strategy (`orderBy`)

- `'relevance'` (default in relevance tiers): Evaluates `ts_rank` and sorts by `relevance DESC`.
- `'recency'`: Sorts by `(id + 0) DESC`. By using the expression `(id + 0)`, PostgreSQL is forced to evaluate the GIN index via Bitmap Index Scan and heapsort the top rows, completely eliminating the 10+ second backward primary key index scan trap.
- `'auto'` (default): Checks token frequencies against the dictionary. If all tokens are frequent ($ndoc > 2000$) and no selective filters are active, routes to `'recency'` for maximum speed; otherwise routes to `'relevance'`.

## 🔋 Advanced Features

### Smart Caching

Enable Redis for distributed production environments:

```typescript
import { RedisCacheProvider } from "pg-smart-search";
const cache = new RedisCacheProvider(myRedisClient);
```

### Parallel Fast-Track

The engine doesn't wait for all strategies. If the fast FTS finds results, it returns them immediately and cancels the slower trigram searches via `AbortSignal`.

### Benchmark Your Data

Test the actual performance on your dataset with the built-in tool:

```bash
npm run bench
```

## 📦 Installation

```bash
npm install pg-smart-search
```

## Why pg-smart-search?

It's the "Golden Mean":

- **Faster than ILIKE**: Uses GIN/GiST trigram and FTS indices with parallel, hedged execution.
- **Cheaper than ES**: Zero extra infrastructure costs if you already use PG.
- **Smarter than standard SQL**: Handles typos, layout issues, and relevance ranking out of the box.

## License

MIT
