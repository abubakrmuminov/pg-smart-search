# pg-smart-search 🚀

A high-performance Search SDK for PostgreSQL that provides speed and relevance comparable to specialized search engines for most use cases, while maintaining 100% database sovereignty.

## 🌟 Key Features

- 🏎️ **Deterministic & Parallel Hybrid Strategy**: Executes lightning-fast linguistic FTS first; on zero rows, launches substring `ILIKE` and SymSpell `dictionary_fuzzy` concurrently, returning exact substring matches or typo-corrected FTS candidates while automatically canceling losing background branches.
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
| 1 worker    | 5.92 ms     | 5.35 ms     | 11.15 ms    | 17.85 ms    | 169 req/s       | 5,066            |
| 8 workers   | 10.32 ms    | 9.15 ms     | 20.35 ms    | 33.05 ms    | 775 req/s       | 23,251           |
| 32 workers  | 34.67 ms    | 35.95 ms    | 61.45 ms    | 84.95 ms    | 923 req/s       | 27,698           |
| 64 workers  | 70.42 ms    | 78.75 ms    | 109.25 ms   | 174.45 ms   | 908 req/s       | 27,285           |

> **Testbed Hardware & Environment**: AMD Ryzen 5 5500U (6C/12T, 15W TDP, AC power / Max Performance mode), 16 GB RAM, Docker Desktop + WSL2, PostgreSQL 16-alpine.
> **Single-Core Architecture & Scaling**: At $C=32$, cold throughput reaches **~920 cold RPS per Node.js process** (Pass 1: 923 RPS, Pass 2: 1,040 RPS, Pass 3: 836 RPS; 3-pass median: 923 RPS) across 1M rows with zero cache hits, driven by SymSpell in-memory candidate generation, B-Tree bounded backward scans (`recency_pk`), and elimination of per-query GUC round-trips.
> The throughput plateau at $C \ge 32$ is strictly the 100% saturation of a single Node.js V8 event loop thread ($923\text{ RPS} \times 1.064\text{ ms} \approx 1{,}000\text{ ms CPU/sec}$). The database connection pool is not exhausted (average active backends: $5.4 - 7.4$ out of $80$ pool connections).
> To scale further beyond 1,000+ uncached RPS, run multiple worker processes via Node.js `cluster` mode or horizontal container replicas.

### Hot Search (in-memory cache, zero DB I/O)

| Concurrency | Avg Latency | p50 Latency | p95 Latency | p99 Latency | Hot Throughput  | Queries Executed |
| :---------- | :---------- | :---------- | :---------- | :---------- | :-------------- | :--------------- |
| 1 worker    | 0.022 ms    | 0.028 ms    | 0.033 ms    | 0.052 ms    | 44,661 req/s    | 1,339,839        |
| 8 workers   | 0.184 ms    | 0.177 ms    | 0.253 ms    | 0.367 ms    | 43,398 req/s    | 1,301,949        |
| 32 workers  | 0.755 ms    | 0.723 ms    | 1.028 ms    | 1.298 ms    | 42,331 req/s    | 1,269,925        |
| 64 workers  | 1.526 ms    | 1.463 ms    | 2.007 ms    | 2.933 ms    | 41,933 req/s    | 1,257,997        |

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
npx pg-smart-search dict:create --table documents --column text --output documents_words
```

### 2. Basic Usage

```typescript
import { TrigramSearchEngine, MemoryCacheProvider } from "pg-smart-search";

const engine = new TrigramSearchEngine(adapter, {
  tableName: "documents",
  searchColumns: ["text", "title"],
  ftsColumn: "search_vector", // Enabled via Turbo Mode
  cacheProvider: new MemoryCacheProvider(),
  dictionary: {
    table: "documents_words",
    deletesTable: "documents_words_deletes", // SymSpell delete-1 variants table
    lexemeTable: "documents_lexemes",         // Stemmed lexeme frequencies for routing
    frequentNdocThreshold: 3000,           // Threshold for recency routing (default: 3000)
    threshold: 0.3,                        // Similarity threshold for words > 6 chars (default: 0.3; words <= 6 chars dynamically use 0.2)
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
- `'recency_pk'`: Sorts by `id DESC` within a bounded window `id > (SELECT coalesce(max(id), 0) - recencyScanDepth FROM table)` (default depth: 100,000). If fewer than `limit` rows are returned, it automatically falls back to safe GIN Bitmap scan `(id + 0) DESC`. Safe only for single ultra-frequent tokens ($ndoc \ge 10{,}000$ and $ndoc\_recent \ge 20$) without additional filters, where execution completes in **$\text{p50} = 0.91\text{ ms}, \max = 3.95\text{ ms}$**.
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
npx pg-smart-search dict:create --table documents --columns text --language english
```
This automatically builds and indexes 3 tables with zero downtime:
1. `documents_words`: Base word vocabulary with B-Tree and GIN trigram indexes for exact and distance-2 fallback lookups.
2. `documents_words_deletes`: Precomputed delete-1 variants for SymSpell symmetric delete candidate retrieval ($p50 = 2.26\text{ ms}$).
3. `documents_lexemes`: Stemmed lexeme document frequencies (`to_tsvector`) with `ndoc_recent` window for accurate stem routing (fixes words like `strikes` where word frequency was low but lexeme frequency was high).

## 🛠️ Unified CLI Toolkit (v3.0.0)

`pg-smart-search` ships with an end-to-end, production-grade CLI suite for database inspection, zero-downtime dictionary lifecycle, schema diagnostics, and real-time query debugging:

```bash
npx pg-smart-search <command> [options]
```

### 1. `init` — Smart Setup Wizard (Interactive & Non-Interactive)
Connects to your database, inspects `public` tables and text columns, suggests the optimal tier (`LITE`, `STANDARD`, `ADVANCED`), creates generated `search_vector` columns with column weighting, and sets up GIN indices:

```bash
# Interactive setup with schema auto-discovery
npx pg-smart-search init

# Non-interactive CI/CD migration with dry-run SQL generation
npx pg-smart-search init --table articles --columns title,body --dry-run --output-sql migration.sql

# Full migration + automatic dictionary tables build
npx pg-smart-search init --table articles --columns title,body --language english --with-dict --yes
```

### 2. `dict:create` / `dict:refresh` — Zero-Downtime Dictionary Manager
Builds or refreshes all 3 v3.0.0 dictionary tables (`*_words`, `*_words_deletes`, `*_lexemes`) with staging tables and an atomic `RENAME` transaction protected by `lock_timeout`:

```bash
# Rebuild dictionary and compute recent statistics over the latest 50,000 rows
npx pg-smart-search dict:create --table articles --columns title,body --recent-window 50000

# Zero-downtime refresh for production cron jobs
npx pg-smart-search dict:refresh --table articles --columns title,body --language english --yes
```

### 3. `doctor` — Schema & Health Audit
Performs a deep diagnostic scan of your database schema, verifying extension installation, stored `tsvector` columns, `gin_trgm_ops` indices, companion dictionary tables, and recency window freshness:

```bash
npx pg-smart-search doctor --table articles
```
Outputs a clean checklist (`✅ OK` / `⚠️ WARN` / `❌ MISSING`) with copy-paste remediation commands.

### 4. `query` — Interactive Search X-Ray & EXPLAIN
Test search queries directly from your terminal to inspect routing decisions, SymSpell typo corrections, and PostgreSQL execution plans:

```bash
# Test exact search with execution timing and snippet previews
npx pg-smart-search query "postgresql performance" --table articles

# Test typo correction and inspect the EXPLAIN (ANALYZE, BUFFERS) plan
npx pg-smart-search query "postgrse perfformance" --table articles --explain
```

### 5. `bench` — Real-World Database Benchmark
Benchmarks your real PostgreSQL tables across multiple concurrency levels using queries generated from your actual data distribution (exact matches, 1-edit typos, substrings, and misses):

```bash
npx pg-smart-search bench --table articles --columns title --concurrency 1,8,32 --duration 10
```
Outputs throughput (`RPS`), latency percentiles (`p50 / p95 / p99`), and routing path distribution.

## 🔋 Advanced Features

### Smart Caching

Enable Redis for distributed production environments:

```typescript
import { RedisCacheProvider } from "pg-smart-search";
const cache = new RedisCacheProvider(myRedisClient);
```

### Parallel Fast-Track

The engine executes a deterministic linguistic FTS search first. If zero rows are returned, it concurrently launches substring `ILIKE` and `SymSpell dictionary -> fts_corrected` in parallel. As soon as the winning branch yields results, the losing background branch is immediately terminated via `AbortSignal` and `pg_cancel_backend()`.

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
