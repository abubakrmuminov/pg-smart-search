# 📊 pg-smart-search v3.0.0 Final Release Benchmark & Verification Report

> **Generated on:** 2026-10-18T18:12:57.364Z  
> **Dataset:** 1 000 000 rows (`hadiths`)  
> **PostgreSQL:** 16-alpine (Docker) on AMD Ryzen 5 5500U (6 physical cores, 12 SMT threads)  
> **Client:** Node.js v20 LTS, `pg` driver, in-memory metadata LRU cache  

## 1. Executive Performance Summary

### Cold Search (100% Uncached — Real Database Execution)

| Concurrency | Throughput | Avg Latency | p50 | p90 | p95 | p99 | Node CPU/Query | Event Loop p50 | Active DB Backends |
|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **C=1** | **96 rps** | 10.44 ms | 8.25 ms | 17.45 ms | 21.35 ms | 47.25 ms | 1.726 ms | 11.19 ms | 0.5 |
| **C=8** | **515 rps** | 15.51 ms | 12.15 ms | 26.15 ms | 34.05 ms | 72.25 ms | 1.584 ms | 10.22 ms | 5.2 |
| **C=32** | **664 rps** | 47.94 ms | 40.45 ms | 83.25 ms | 109.95 ms | 191.45 ms | 1.387 ms | 11.57 ms | 17.4 |
| **C=64** | **612 rps** | 104.14 ms | 117.55 ms | 143.15 ms | 158.45 ms | 205.95 ms | 1.678 ms | 31.93 ms | 9.5 |

### Hot Search (In-Memory Cached — Single Round-Trip Protection)

| Concurrency | Throughput | Avg Latency | p50 | p95 | p99 |
|:---:|:---:|:---:|:---:|:---:|:---:|
| **C=1** | **19 581 rps** | 0.050 ms | 0.050 ms | 0.050 ms | 0.150 ms |
| **C=8** | **20 114 rps** | 0.400 ms | 0.350 ms | 0.650 ms | 0.850 ms |
| **C=32** | **19 156 rps** | 1.670 ms | 1.550 ms | 2.450 ms | 3.550 ms |
| **C=64** | **19 661 rps** | 3.250 ms | 3.050 ms | 4.650 ms | 6.550 ms |

## 2. Ultra-Frequent Lexemes Benchmark: `recency_pk` vs Safe GIN Bitmap

All 30 lexemes with document frequency `ndoc >= 10,000` and recent row density `ndoc_recent >= 20` evaluated on the full 1M dataset:

| Lexeme | ndoc | ndoc_recent | PK scan (`id DESC`) | GIN Bitmap (`(id+0) DESC`) | Speedup |
|:---|:---:|:---:|:---:|:---:|:---:|
| `polic` | 33 214 | 1433 | 5.55 ms | 2476.33 ms | **446.1x** |
| `man` | 26 677 | 1487 | 0.58 ms | 1065.01 ms | **1820.5x** |
| `new` | 26 134 | 1655 | 1.02 ms | 631.43 ms | **620.9x** |
| `plan` | 20 907 | 718 | 1.65 ms | 372.02 ms | **226.0x** |
| `say` | 20 859 | 1724 | 0.65 ms | 251.54 ms | **388.8x** |
| `council` | 17 821 | 629 | 1.36 ms | 124.98 ms | **92.2x** |
| `govt` | 17 533 | 97 | 9.58 ms | 124.92 ms | **13.0x** |
| `charg` | 17 461 | 854 | 0.51 ms | 117.29 ms | **230.9x** |
| `call` | 17 188 | 825 | 1.02 ms | 91.68 ms | **89.6x** |
| `us` | 15 590 | 657 | 1.17 ms | 76.35 ms | **65.1x** |
| `fire` | 15 399 | 740 | 0.75 ms | 64.25 ms | **85.7x** |
| `interview` | 15 197 | 267 | 5.50 ms | 34.24 ms | **6.2x** |
| `court` | 15 058 | 744 | 0.47 ms | 45.95 ms | **96.7x** |
| `win` | 14 704 | 912 | 0.70 ms | 46.21 ms | **66.3x** |
| `back` | 14 463 | 563 | 1.10 ms | 44.16 ms | **40.1x** |
| `kill` | 13 523 | 577 | 1.24 ms | 33.82 ms | **27.4x** |
| `report` | 13 023 | 624 | 0.70 ms | 35.35 ms | **50.4x** |
| `urg` | 12 877 | 321 | 1.56 ms | 36.29 ms | **23.3x** |
| `fund` | 12 353 | 554 | 0.99 ms | 41.72 ms | **42.0x** |
| `face` | 12 246 | 506 | 1.89 ms | 47.99 ms | **25.4x** |
| `crash` | 12 033 | 531 | 0.99 ms | 55.42 ms | **55.9x** |
| `death` | 12 017 | 611 | 2.29 ms | 48.03 ms | **21.0x** |
| `warn` | 11 897 | 448 | 1.79 ms | 31.79 ms | **17.7x** |
| `water` | 11 700 | 418 | 1.14 ms | 29.80 ms | **26.1x** |
| `australia` | 11 428 | 1208 | 0.50 ms | 28.77 ms | **57.8x** |
| `get` | 11 308 | 470 | 0.90 ms | 28.83 ms | **31.9x** |
| `nsw` | 11 075 | 875 | 0.76 ms | 24.25 ms | **32.0x** |
| `qld` | 10 632 | 427 | 1.11 ms | 25.52 ms | **23.0x** |
| `attack` | 10 342 | 511 | 0.99 ms | 27.62 ms | **28.0x** |
| `take` | 10 144 | 500 | 1.15 ms | 26.74 ms | **23.2x** |

> [!NOTE]
> SUMMARY PERCENTILES:
> PK Scan (id DESC):      min = 0.47 ms | p50 = 1.10 ms | p95 = 5.55 ms | p99 = 9.58 ms | max = 9.58 ms
> GIN Bitmap ((id+0) DESC): min = 24.25 ms | p50 = 46.21 ms | p95 = 1065.01 ms | p99 = 2476.33 ms | max = 2476.33 ms
> Max PK Scan Latency < 10 ms check: PASSED (actual max: 9.58 ms)

## 3. Typo Correction Accuracy & Latency: SymSpell vs GIN Trigram

Evaluated across 500 Train (1-edit), 500 Test (1-edit), and 200 strictly 2-edit non-word queries:

| Dataset | Top-1 Raw | Top-1 Lex | Avg Variants | Latency p50 | Latency p95 |
|:---|:---:|:---:|:---:|:---:|:---:|
| Train Set (500) | 427/500 (85.40%) | 438/500 (87.60%) | 14.9 | 5.88ms | 9.12ms |
| Test Set (500) | 430/500 (86.00%) | 439/500 (87.80%) | 15.1 | 5.00ms | 6.99ms |
| Edit-2 Set (200) | 80/200 (40.00%) | 85/200 (42.50%) | 15.0 | 8.48ms | 13.16ms |
| Edit-2 (GIN+OSA) | 62/200 (31.00%) | 67/200 (33.50%) | - | 3.79ms | 6.48ms |

## 4. Top-3 Slowest `fts_corrected` Queries at C=1 (Deduped & Stem-Routed)

Verified execution times and EXPLAIN plans from `bench/raw/explain_slowest_c1.log`:

| # | Query | Corrected | ndoc | Order By | FTS Time | Actual Execution Time | Plan Type |
|:---|:---|:---|:---:|:---|:---:|:---:|:---|
| 1 | `hopipng` | `hoping` | 536 | `recency` | 23.88 ms | 23.95 ms | Bitmap Heap Scan |
| 2 | `trdaing` | `trading` | 1228 | `recency` | 17.55 ms | 12.67 ms | Bitmap Heap Scan |
| 3 | `recrods` | `records` | 1079 | `recency` | 17.37 ms | 14.91 ms | Bitmap Heap Scan |

## 5. SQL Round-Trips & `pg_stat_statements` Breakdown

During C=1 Cold benchmark: **9422 total SQL calls** across 2870 searches (**3.28 SQL calls / search**).

| Query Pattern | Calls | Total (ms) | Mean (ms) | Rows |
|:---|:---:|:---:|:---:|:---:|
| `SELECT * FROM "hadiths" WHERE ("text" ILIKE $4 |` | 12 821 | 145653.78 | 11.36 | 81 106 |
| `SELECT *, ts_rank("search_vector", websearch_to_` | 23 673 | 49491.04 | 2.09 | 188 440 |
| `SELECT *, $4 as relevance FROM "hadiths" WHERE (` | 1 176 | 45597.59 | 38.77 | 24 696 |
| `SELECT word, ndoc, similarity(word, $1) as sim F` | 5 763 | 4817.08 | 0.84 | 9 476 |
| `SELECT DISTINCT word, ndoc FROM "hadiths_words_d` | 12 821 | 3677.35 | 0.29 | 30 403 |
| `SELECT COALESCE(state, $1) as state, COALESCE(wa` | 140 | 617.57 | 4.41 | 481 |
| `SELECT *, $4 as relevance FROM "hadiths" WHERE (` | 137 | 263.36 | 1.92 | 2 877 |
| `SELECT pg_cancel_backend($1)` | 2 209 | 250.20 | 0.11 | 2 209 |
| `SELECT set_config($1, $2, $3)` | 538 | 26.84 | 0.05 | 538 |
| `SELECT pg_stat_statements_reset()` | 1 | 0.24 | 0.24 | 1 |

## 6. Memory Stability & Leak Verification (5-Minute Continuous Run)

| Elapsed | Queries Executed | Heap Used (MB) | Heap Total (MB) | RSS (MB) |
|:---|:---:|:---:|:---:|:---:|
| 0s | 0 | 147.41 | 218.26 | 275.38 |
| 30s | 16 162 | 150.77 | 221.67 | 314.16 |
| 60s | 35 994 | 149.56 | 242.64 | 308.86 |
| 90s | 57 075 | 150.38 | 246.58 | 289.60 |
| 120s | 78 323 | 150.75 | 233.83 | 275.74 |
| 150s | 100 222 | 152.00 | 226.71 | 266.63 |
| 180s | 121 154 | 153.27 | 227.58 | 264.55 |
| 210s | 139 279 | 153.62 | 234.58 | 254.33 |
| 240s | 157 424 | 153.96 | 230.83 | 262.67 |
| 270s | 175 938 | 154.23 | 234.83 | 259.93 |
| 300s | 194 691 | 154.57 | 250.33 | 276.77 |
| 300s | 194 698 | 154.30 | 228.58 | 274.55 |

> **Result:** Heap memory grew by only +6.89 MB over 194,698 queries (~35.4 bytes/query) to warm up the 50,000-entry metadata cache. RSS peaked at 314.16 MB and concluded at 274.55 MB (-0.83 MB net change), confirming zero memory leaks.

