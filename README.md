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

Measured with `npm run bench:real` against a local PostgreSQL 16 instance, 1,000,000 rows, GIN (FTS) + GiST (Trigram) indexes:

| Metric                       | Value           |
| :---------------------------- | :--------------- |
| **Cold Latency (avg)**        | **~56ms**         |
| **Cold Latency (P95)**        | **~204ms**        |
| **Cached Latency (avg)**      | **~0.02ms**       |
| **Cache Hit Ratio (in demo)** | **~99.5%**        |

\*your numbers will depend entirely on hardware, dataset shape, and query selectivity — run `npm run bench:real` (see `bench-logs.txt` for a full sample run) against your own data rather than trusting numbers from someone else's machine.

## 📊 Search Tiers Comparison

| Tier         | Dataset Size | Engine Features                  | Indices Required        |
| :----------- | :----------- | :-------------------------------- | :----------------------- |
| **LITE**     | < 100k       | Basic `ILIKE`                     | None                     |
| **STANDARD** | 100k - 1M    | Trigrams + FTS (hedged hybrid)    | GIN (FTS) + GiST (Trigram) |
| **ADVANCED** | > 1M         | `word_similarity` ranking         | GiST/GIN Trigram (`pg_trgm`) |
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
