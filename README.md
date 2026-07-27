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
**1,000,000 rows**, GIN (FTS) + GIN (Trigram) indexes, `npm run db:seed`.

### Cold Search (no cache, real DB I/O)

| Concurrency | Avg | p50 | p95 | p99 | Throughput |
| :---------- | :-- | :-- | :-- | :-- | :--------- |
| 1 worker    | 5.9 ms | 5.0 ms | 9.3 ms | 11.8 ms | 170 req/s |
| 8 workers   | 6.6 ms | 6.0 ms | 9.5 ms | 22.5 ms | 1 208 req/s |
| 32 workers  | 565 ms | 553 ms | 1 100 ms | 1 323 ms | 55 req/s |
| 64 workers  | 815 ms | 821 ms | 2 423 ms | 2 677 ms | 71 req/s |

> **Note on 32/64-worker degradation**: at high concurrency the in-flight request
> deduplication lock (`inFlightRequests`) serialises identical queries, which turns
> parallelism into a queue. This is a known bottleneck being addressed in the next
> performance phase. At realistic concurrency (≤ 8 workers per process) cold
> performance is excellent and scales almost linearly.

### Hot Search (in-memory cache, zero DB I/O)

| Concurrency | Avg | p50 | p95 | p99 | Throughput |
| :---------- | :-- | :-- | :-- | :-- | :--------- |
| 1 worker    | 0.057 ms | 0.038 ms | 0.126 ms | 0.188 ms | 17 377 req/s |
| 8 workers   | 0.344 ms | 0.311 ms | 0.552 ms | 0.867 ms | 22 649 req/s |
| 32 workers  | 1.958 ms | 1.835 ms | 3.382 ms | 4.234 ms | 15 257 req/s |
| 64 workers  | 2.935 ms | 2.886 ms | 4.159 ms | 4.288 ms | 19 993 req/s |

\*Numbers depend on hardware, dataset shape and query selectivity — run
`npm run bench:real` against your own data. Full run data is stored in
[`bench/baseline-1.4.1.json`](./bench/baseline-1.4.1.json).

## 📊 Search Tiers Comparison

| Tier         | Dataset Size | Engine Features                  | Indices Required        |
| :----------- | :----------- | :-------------------------------- | :----------------------- |
| **LITE**     | < 100k       | Basic `ILIKE`                     | None                     |
| **STANDARD** | 100k - 1M    | Trigrams + FTS (hedged hybrid)    | GIN (FTS) + GIN (Trigram) |
| **ADVANCED** | > 1M         | `word_similarity` ranking         | GIN Trigram (`pg_trgm`) |
| **VECTOR**   | Semantic     | OpenAI/Gemini                     | `pgvector` (HNSW)        |

Note: ADVANCED still computes and sorts `word_similarity` in memory for every row that survives the `WHERE` filter — Postgres has no index type that can serve that ordering directly, so this tier trades index-only scans for a wider trigram-indexed pre-filter, not for order-preserving index lookups.


## 🛠️ Quick Start

### 1. Interactive Setup

The easiest way to initialize your database and generate configuration:

```bash
npm run init
```

### 2. Basic Usage

```typescript
import { TrigramSearchEngine, MemoryCacheProvider } from "pg-smart-search";

const engine = new TrigramSearchEngine(adapter, {
  tableName: "hadiths",
  searchColumns: ["text", "title"],
  ftsColumn: "search_vector", // Enabled via Turbo Mode
  cacheProvider: new MemoryCacheProvider(),
  defaultTTL: 3600,
});

const results = await engine.search({
  query: "prayrr", // Typo handled by Fuzzy fallback
  language: "ru", // Supports automatic layout/transliteration correction
});

// Keyset (cursor) pagination is a separate path: it bypasses fuzzy fallback
// entirely and only works against the id-ordered STANDARD/LITE search.
const nextPage = await engine.search({
  query: "prayer",
  cursor: lastSeenId,
});
```

### 3. Integrated Migrations (v1.2)

You can now apply indices directly through the CLI:

```bash
npm run init
# Choose "Apply migrations directly to database"
```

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
