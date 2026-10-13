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
- **Two-Stage Dictionary Fuzzy Search with OSA Reranking & Edit-1 B-Tree Union**:
  - Candidate retrieval combines GIN trigram top-30 with in-memory generated edit-1 distance variants queried against the unique B-Tree index on `hadiths_words`.
  - Solves the low trigram similarity recall squeeze for words with transposition/omission errors (e.g. `wrold`, `gogue`).
  - TypeScript Optimal String Alignment (OSA / Damerau-Levenshtein with adjacent transpositions) reranks candidates:
    - Filters out candidates with $\text{OSA} > 2$ ($\text{OSA} > 1$ for tokens $\le 4$ chars).
    - Sorts by $\text{OSA}$ distance ascending, then document frequency ($ndoc$) descending, then trigram similarity descending.
    - Yields **86.0% Top-1 exact raw accuracy** and **87.8% Top-1 lexeme accuracy** on 1M Kaggle corpus (100% of residual test errors are genuine ties where the original word and another dictionary word share the identical minimal OSA distance, resolved by frequency).
- **Deterministic Priority & Substring Match Rule**:
  - If ILIKE finds an exact substring match, results are returned immediately with `path: 'standard'` without modifying the query or attaching `correctedFrom`.
  - Prevents false-positive dictionary corrections on intentional substring searches.
- **Connection Pool Protection & Semaphore**:
  - Dynamic concurrency limiting via `adapter.getPoolStats()` when available.
  - Defaults to limit 5 only for legacy text fuzzy scans (`!config.dictionary`), and unconstrained concurrency for dictionary lookups when pool stats are not present.
  - Excess fuzzy queries return gracefully with `metadata.path: 'fuzzy_skipped'`.
  - Cache provider explicitly ignores transient outcomes (`fuzzy_skipped`, `fuzzy_timeout`, aborted searches).
- **Execution Path & Stage Telemetry**:
  - Distinct execution path diagnostics: `fts_relevance`, `fts_recency`, `standard`, `dictionary_fuzzy`, `fuzzy`, `fuzzy_skipped`, `miss`.
  - Detailed stage latency breakdown in `metadata.timings`: `fts_first_ms`, `dict_lookup_ms`, `ilike_ms`, `fts_corrected_ms`, and `total_ms`.
  - SQL round-trip count tracking in `metadata.roundTrips`.

---

## [2.0.0] - 2026-09-15
- Keyset pagination with cursor support.
- Real-world benchmark suite with categorized queries.
- Initial PostgreSQL 16 performance optimizations.
