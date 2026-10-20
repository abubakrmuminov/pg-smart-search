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

## 🚀 Performance Benchmarks (v3.0.0)

Measured with `npm run bench:real` inside Docker container against PostgreSQL 16 —
**1,000,000 real news headlines** (Kaggle dataset), GIN (FTS) + GIN (Trigram) indexes.
Duration: 30 seconds benchmark + 5 seconds warmup per concurrency level.

### Cold Search (no cache, categorized queries across 1M rows)

| Concurrency | Avg Latency | p50 Latency | p95 Latency | p99 Latency | Cold Throughput | Queries Executed |
| :---------- | :---------- | :---------- | :---------- | :---------- | :-------------- | :--------------- |
| 1 worker    | 10.7 ms     | 9.6 ms      | 23.5 ms     | 39.3 ms     | 93 req/s        | 2,796            |
| 8 workers   | 20.7 ms     | 19.8 ms     | 39.6 ms     | 55.9 ms     | 386 req/s       | 11,577           |
| 32 workers  | 79.2 ms     | 79.7 ms     | 139.1 ms    | 179.4 ms    | 404 req/s       | 12,130           |
| 64 workers  | 160.1 ms    | 167.2 ms    | 266.4 ms    | 314.5 ms    | 399 req/s       | 12,014           |

> **Honest Single-Core CPU Ceiling**: At $C \ge 8$, cold throughput plateaus at **~390–405 RPS per Node.js process** because a single Node.js thread reaches 100% CPU saturation (as confirmed by V8 CPU profiling: 93.4% active CPU, with socket `writev` and SQL buffer serialization consuming ~32% self-time).
> The database backend remains underutilized (average active backends: 2.5, PostgreSQL CPU: ~4 cores out of 12).
> As predicted by Little's Law ($C / \text{Throughput} = \text{Latency}$), the latency increase from $C=8$ to $C=64$ is queuing delay in the single Node.js event loop.
> To achieve 1,000+ uncached RPS, run multiple worker processes via Node.js `cluster` mode or Kubernetes pods.

### Hot Search (in-memory cache, zero DB I/O)

| Concurrency | Avg Latency | p50 Latency | p95 Latency | p99 Latency | Hot Throughput  | Queries Executed |
| :---------- | :---------- | :---------- | :---------- | :---------- | :-------------- | :--------------- |
| 1 worker    | 0.060 ms    | 0.050 ms    | 0.150 ms    | 0.150 ms    | 17,653 req/s    | 529,584          |
| 8 workers   | 0.440 ms    | 0.350 ms    | 0.750 ms    | 1.150 ms    | 18,203 req/s    | 546,077          |
| 32 workers  | 1.870 ms    | 1.550 ms    | 3.050 ms    | 4.750 ms    | 17,084 req/s    | 512,508          |
| 64 workers  | 3.670 ms    | 3.150 ms    | 5.650 ms    | 8.850 ms    | 17,411 req/s    | 522,338          |

\*Raw data, execution plans, and V8 profiles are stored in [`bench/results-3.0.0.json`](./bench/results-3.0.0.json) and [`bench/raw/`](./bench/raw/).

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
    deletesTable: "hadiths_words_deletes", // SymSpell delete-1 variants table
    lexemeTable: "hadiths_lexemes",         // Stemmed lexeme frequencies for routing
    frequentNdocThreshold: 3000,           // Threshold for recency routing (default: 3000)
    threshold: 0.3,
    minNdoc: 2,
  },
});

// FTS search with automatic frequency-based order routing
const results = await engine.search({
  query: "knowledge actions",
  orderBy: "auto", // 'relevance' (ts_rank), 'recency' ((id + 0) DESC), 'recency_pk' (id DESC), or 'auto'
});

// Typo correction via SymSpell Symmetric Delete + OSA Reranking
const corrected = await engine.search({
  query: "knwoledge actinos",
});
// corrected.metadata.path === 'dictionary_fuzzy'
// corrected.metadata.correctedFrom === 'knwoledge actinos'
```

### 3. FTS Ordering Strategy (`orderBy`) & Threshold Justification

- `'relevance'`: Evaluates `ts_rank` and sorts by `relevance DESC`.
- `'recency'`: Sorts by `(id + 0) DESC`. By using the expression `(id + 0)`, PostgreSQL is forced to evaluate the GIN index via Bitmap Index Scan and heapsort the top rows, completely eliminating the 10+ second backward primary key index scan trap.
- `'recency_pk'`: Sorts by `id DESC` within a bounded window `id > (SELECT coalesce(max(id), 0) - recencyScanDepth FROM table)` (default depth: 100,000). If fewer than `limit` rows are returned, it automatically falls back to safe GIN Bitmap scan `(id + 0) DESC`. Safe only for single ultra-frequent tokens ($ndoc \ge 10{,}000$ and $ndoc\_recent \ge 20$) without additional filters, where execution completes in **$0.48 - 0.91\text{ ms}$**.
- `'auto'` (default): Checks token frequencies and recent density in the in-memory metadata cache.
  - If all tokens are frequent ($ndoc > 3000$) and no selective filters are active, routes to recency.
  - If the query is a single ultra-frequent token with confirmed recent density ($ndoc \ge 10{,}000$ and $ndoc\_recent \ge 20$), routes to `'recency_pk'`.
  - If $ndoc \ge 10{,}000$ but $ndoc\_recent < 20$ (e.g. stale stats or archived word), automatically routes to safe GIN Bitmap `(id + 0) DESC`.
  - Otherwise routes to `'relevance'`.

> **Why `frequentNdocThreshold = 3000`?**
> Empirical EXPLAIN benchmarks on 1M rows show:
> - At $ndoc < 3000$, `ts_rank` overhead is low ($< 10\text{ ms}$) and relevance ranking provides valuable semantic ordering.
> - At $ndoc \approx 3000$ (e.g. `japan`, $ndoc = 3001$), `(id + 0) DESC` Bitmap Scan executes in **$8.8\text{ ms}$** vs **$215.4\text{ ms}$** for Backward PK Scan.
> - At $ndoc \ge 10000$ with recent density (e.g. `polic`, $ndoc = 33214$), Bounded Backward Scan on PK takes **$0.62\text{ ms}$** vs **$60.1\text{ ms}$** for Bitmap Scan (a ~96x speedup).
> - When $ndoc \ge 10000$ but $ndoc\_recent < 20$, the SDK safely routes to `(id + 0) DESC`, executing in **$4 - 52\text{ ms}$** and avoiding the 12.8-second runaway backward scan trap.

### 4. Zero-Downtime Dictionary & Companion Tables

Create the full dictionary suite via CLI:
```bash
npx pg-smart-search dict:create --table hadiths --column text --language english
```
This automatically builds and indexes 3 tables:
1. `hadiths_words`: Base word vocabulary with B-Tree and GIN trigram indexes for exact and distance-2 fallback lookups.
2. `hadiths_words_deletes`: Precomputed delete-1 variants for SymSpell symmetric delete candidate retrieval ($p50 = 2.26\text{ ms}$).
3. `hadiths_lexemes`: Stemmed lexeme document frequencies (`to_tsvector`) for accurate stem routing (fixes words like `strikes` where word frequency was low but lexeme frequency was high).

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
