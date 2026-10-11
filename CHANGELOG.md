# Changelog

All notable changes to this project will be documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [3.0.0] - 2026-10-11

### 💥 Breaking Changes
- **Node.js Runtime Requirement**: Requires Node.js `>= 20.3.0` due to native `AbortSignal.any()` and `AbortSignal.timeout()`.
- **Deterministic Hybrid Search Routing**: Eliminated non-deterministic `Promise.race([fts, ilike])`. Hybrid search now deterministically queries FTS first. Standard ILIKE and dictionary fuzzy fallbacks are only triggered if FTS yields zero matches.
- **FTS Ordering & Safe Recency**:
  - Added `orderBy: 'relevance' | 'recency' | 'auto'` option to `SearchOptions` (defaults to `'auto'`).
  - Recency ordering uses `ORDER BY (id + 0) DESC`, structurally preventing PostgreSQL from taking a catastrophic backward index scan on primary keys across large tables.
  - In `'auto'` mode, queries dynamically route to `'recency'` only when all tokens are confirmed frequent in the dictionary ($ndoc > 2000$) and no selective filters/language conditions are active; otherwise `'relevance'` (via `ts_rank`) is used.

### ✨ Added
- **Two-Stage Dictionary Fuzzy Search with OSA Reranking**:
  - Candidate retrieval queries PostgreSQL using GIN trigram index with dynamic similarity threshold ($0.2$ for short tokens $\le 6$ characters, $0.3$ for longer tokens).
  - TypeScript Optimal String Alignment (OSA / Damerau-Levenshtein with adjacent transpositions) reranks candidates:
    - Filters out candidates with $\text{OSA} > 2$ ($\text{OSA} > 1$ for tokens $\le 4$ chars).
    - Sorts by $\text{OSA}$ distance ascending, then document frequency ($ndoc$) descending, then trigram similarity descending.
    - Yields $84.8\%$ Top-1 exact raw accuracy and $86.6\%$ Top-1 lexeme accuracy on 1M corpus (with $15.0\%$ of residual errors being mathematically unresolvable ties between words at identical edit distance).
- **Zero-Downtime Dictionary CLI (`pg-smart-search dict:create`)**:
  - Builds pre-aggregated word dictionary via unstemmed `simple` text search configuration.
  - Preserves all valid alphabetic words with $ndoc \ge 1$ so exact-lookup never falsely corrects rare valid words in multi-word queries.
  - Pre-builds GIN trigram and unique B-Tree indexes on a staging table `_new`, runs `ANALYZE`, and performs an atomic swap within a transaction under `SET LOCAL lock_timeout = '2s'` with 3 automatic retries.
  - Safe replacement without `CASCADE` drops.
- **Connection Pool Protection & Semaphore**:
  - Concurrency limiter (`maxFuzzyConcurrency`, default 3) protects database connection pools under burst load. Excess fuzzy queries return gracefully with `metadata.path: 'fuzzy_skipped'`.
  - Cache provider explicitly ignores transient outcomes (`fuzzy_skipped`, `fuzzy_timeout`, aborted searches).
- **Execution Path Telemetry**:
  - Distinct execution path diagnostics: `fts_relevance`, `fts_recency`, `standard`, `dictionary_fuzzy`, `fuzzy`, `fuzzy_skipped`, `miss`.
  - Cold and hot throughput reported separately in benchmarks.

---

## [2.0.0] - 2026-09-15
- Keyset pagination with cursor support.
- Real-world benchmark suite with categorized queries.
- Initial PostgreSQL 16 performance optimizations.
