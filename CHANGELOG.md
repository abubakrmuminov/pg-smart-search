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
  - Added `orderBy: 'relevance' | 'recency' | 'recency_pk' | 'auto'` option to `SearchOptions` (defaults to `'auto'`).
  - Recency ordering uses `ORDER BY (id + 0) DESC`, structurally preventing PostgreSQL from taking a catastrophic backward index scan on primary keys across large tables.
  - Ultra-frequent single tokens ($ndoc \ge 10{,}000$) without filters automatically use `recency_pk` (`ORDER BY id DESC`), achieving sub-millisecond execution ($0.39\text{ ms}$) safely.
  - In `'auto'` mode, queries dynamically route to `'recency'` only when all tokens are confirmed frequent in the dictionary ($ndoc > \text{frequentNdocThreshold}$, default: `3000`) and no selective filters/language conditions are active; otherwise `'relevance'` (via `ts_rank`) is used.
- **Precomputed SymSpell & Lexeme Tables**:
  - The dictionary architecture now utilizes two companion tables automatically managed by `dict:create`:
    - `${table}_words_deletes`: Precomputed delete-1 variants for SymSpell candidate retrieval, replacing heavy runtime combinatorial generation with an indexed B-Tree lookup.
    - `${table}_lexemes`: Stemmed lexeme document frequencies (`to_tsvector`) for accurate stem routing (fixes words like `strikes` where word frequency was low but lexeme frequency was high).

### ✨ Added
- **In-Memory Dictionary Metadata Cache (`DictionaryMetadataCache`)**:
  - Built-in LRU cache for word existence and lexeme document frequencies.
  - Completely eliminates database round-trips for exact token verification and routing on warm words (cutting SQL calls per search to $\le 2$).
  - Resettable via `engine.resetDictionaryCache()`.
- **SymSpell Symmetric Delete Spelling Correction with OSA Reranking**:
  - Client sends only $\sim 14$ strings (token + delete-1 + transpositions) instead of $500+$ variants.
  - Sub-millisecond candidate lookup ($p50 = 2.26\text{ ms}$) with $86.0\%$ Top-1 Raw and $87.8\%$ Top-1 Lexeme accuracy on test set.
  - Retains GIN trigram fallback for distance-2 typos when SymSpell returns 0 candidates.
- **Dynamic Language Support in Stem Routing**:
  - Stem routing validates languages via `SqlSanitizer.validateLanguage()` supporting ISO codes (`en`, `ru`, `de`, `es`, etc.) without hardcoded fallbacks.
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
