

# pg-smart-search 🚀

Un SDK de búsqueda de alto rendimiento para PostgreSQL que ofrece velocidad y relevancia comparables a motores de búsqueda especializados para la mayoría de los casos de uso, manteniendo al mismo tiempo la soberanía total de la base de datos.

## 🌟 Características Principales

- 🏎️ **Estrategia de búsqueda paralela**: Ejecuta búsquedas FTS y Trigram concurrentemente (con apuestas de cobertura, no carreras a ciegas) y devuelve resultados tan pronto como una rama encuentra coincidencias.
- 🧟 **Prevención de consultas zombi**: Cancela automáticamente la consulta en segundo plano perdedora mediante `AbortSignal` tan pronto como se encuentra un ganador.
- ⚡ **Modo Turbo (AOT)**: Soporte para columnas generadas almacenadas (`tsvector`) para búsquedas lingüísticas ultra rápidas.
- 🧠 **Recuperación híbrida inteligente**: FTS/ILIKE -> Trigram Fuzzy -> Corrección de distribución de teclado -> Transliteración ISO 9 (las dos últimas solo se activan cuando se pasa `language: 'ru'`).
- 🗄️ **Caché profesional**: Proveedores integrados de Memoria y Redis con TTL configurable.
- 🏆 **Clasificación y relevancia**: Clasificación nativa de PostgreSQL mediante `ts_rank` (nivel FTS) y `word_similarity` (niveles Trigram).
- 🤖 **Búsqueda vectorial semántica**: Soporte integrado para embeddings de OpenAI y Google Gemini mediante `pgvector`.
- 🛡️ **Seguridad empresarial (v1.1+)**: Consultas parametrizadas, lista blanca estricta de `SqlSanitizer` para identificadores y claves de filtro seguras contra inyecciones.
- 🏥 **Sistema de fiabilidad**: Controles de `health()` integrados, protecciones contra agotamiento de memoria (`MAX_ROWS`), **deduplicación de solicitudes en tránsito** (contada por referencias, para que las búsquedas idénticas concurrentes compartan una sola consulta en lugar de golpear la BD cada una), y **colas de limitación de tasa inteligentes** (p-queue) para APIs de IA.
- ⏱️ **Redes verdaderamente libres de congelaciones**: La propagación nativa de `AbortController` garantiza que los tiempos de espera (10s) cancelen realmente las solicitudes fetch subyacentes.
- 🛂 **Cumplimiento ISO 9**: Transliteración estandarizada de cirílico a latino para fiabilidad en búsquedas entre idiomas.
- ⏭️ **Paginación por clave (Keyset)**: Paginación basada en `cursor` para la ruta STANDARD/LITE ordenada por id. No disponible en búsquedas ordenadas por relevancia (ADVANCED/VECTOR/recuperación fuzzy): estas arrojan `UnsupportedCursorError` ya que un orden por relevancia no puede paginarse con `WHERE id > cursor`; usa `page`/`limit` en su lugar.
- 🚀 **Suite de migración por CLI**: Herramienta automatizada e interactiva para la configuración de la base de datos y migración de índices.
- 📊 **Monitoreo y métricas**: Seguimiento en tiempo real mediante `engine.metrics.getSummary()` — `cacheHitRate`, `avgDbLatencyMs`, `providerErrors` (fallos de embeddings de IA), `searchErrors` (todos los demás fallos).

## 🚀 Benchmarks de Rendimiento

Medido con `npm run bench:real` contra una instancia local de PostgreSQL 16 — `1,000,000 filas`, índices GIN (FTS) + GIN (Trigram), `npm run db:seed`.

### Búsqueda en frío (sin caché, E/S real de BD)

| Concurrencia | Promedio | p50 | p95 | p99 | Rendimiento |
| :---------- | :-- | :-- | :-- | :-- | :--------- |
| 1 worker    | 5.9 ms | 5.0 ms | 9.3 ms | 11.8 ms | 170 req/s |
| 8 workers   | 6.6 ms | 6.0 ms | 9.5 ms | 22.5 ms | 1 208 req/s |
| 32 workers  | 565 ms | 553 ms | 1 100 ms | 1 323 ms | 55 req/s |
| 64 workers  | 815 ms | 821 ms | 2 423 ms | 2 677 ms | 71 req/s |

> **Nota sobre la degradación en 32/64 workers**: a alta concurrencia, el bloqueo de deduplicación de solicitudes en tránsito (`inFlightRequests`) serializa las consultas idénticas, convirtiendo el paralelismo en una cola. Este es un cuello de botella conocido que se está abordando en la siguiente fase de rendimiento. En concurrencias realistas (≤ 8 workers por proceso), el rendimiento en frío es excelente y escala casi linealmente.

### Búsqueda en caliente (caché en memoria, cero E/S de BD)

| Concurrencia | Promedio | p50 | p95 | p99 | Rendimiento |
| :---------- | :-- | :-- | :-- | :-- | :--------- |
| 1 worker    | 0.057 ms | 0.038 ms | 0.126 ms | 0.188 ms | 17 377 req/s |
| 8 workers   | 0.344 ms | 0.311 ms | 0.552 ms | 0.867 ms | 22 649 req/s |
| 32 workers  | 1.958 ms | 1.835 ms | 3.382 ms | 4.234 ms | 15 257 req/s |
| 64 workers  | 2.935 ms | 2.886 ms | 4.159 ms | 4.288 ms | 19 993 req/s |

\*Los números dependen del hardware, la forma del conjunto de datos y la selectividad de la consulta: ejecuta `npm run bench:real` contra tus propios datos. Los datos completos de la ejecución se almacenan en [`bench/baseline-1.4.1.json`](./bench/baseline-1.4.1.json).

## 📊 Comparación de Niveles de Búsqueda

| Nivel        | Tamaño del conjunto | Características del motor              | Índices requeridos        |
| :----------- | :----------- | :-------------------------------- | :----------------------- |
| **LITE**     | < 100k       | `ILIKE` básico                     | Ninguno                    |
| **STANDARD** | 100k - 1M    | Trigramas + FTS (híbrido con cobertura)    | GIN (FTS) + GIN (Trigram) |
| **ADVANCED** | > 1M         | Clasificación `word_similarity`         | GIN Trigram (`pg_trgm`) |
| **VECTOR**   | Semántico      | OpenAI/Gemini                     | `pgvector` (HNSW)        |

Nota: ADVANCED aún calcula y ordena `word_similarity` en memoria para cada fila que sobrevive al filtro `WHERE` — Postgres no tiene un tipo de índice que pueda servir ese ordenamiento directamente, por lo que este nivel intercambia exploraciones solo de índice por un pre-filtro más amplio con índice trigram, no por búsquedas de índice que preserven el orden.

## 🛠️ Inicio Rápido

### 1. Configuración Interactiva

La forma más sencilla de inicializar tu base de datos y generar la configuración:

```bash
npm run init
```

### 2. Uso Básico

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

### 3. Migraciones Integradas (v1.2)

Ahora puedes aplicar índices directamente a través de la CLI:

```bash
npm run init
# Choose "Apply migrations directly to database"
```

## 🔋 Características Avanzadas

### Caché Inteligente

Habilita Redis para entornos de producción distribuidos:

```typescript
import { RedisCacheProvider } from "pg-smart-search";
const cache = new RedisCacheProvider(myRedisClient);
```

### Vía rápida paralela

El motor no espera a todas las estrategias. Si el FTS rápido encuentra resultados, los devuelve inmediatamente y cancela las búsquedas trigram más lentas mediante `AbortSignal`.

### Prueba de rendimiento de tus datos

Prueba el rendimiento real en tu conjunto de datos con la herramienta integrada:

```bash
npm run bench
```

## 📦 Instalación

```bash
npm install pg-smart-search
```

## ¿Por qué pg-smart-search?

Es el "equilibrio perfecto":

- **Más rápido que ILIKE**: Utiliza índices trigram GIN/GiST y FTS con ejecución paralela y de cobertura.
- **Más económico que ES**: Cero costos adicionales de infraestructura si ya usas PG.
- **Más inteligente que SQL estándar**: Maneja errores tipográficos, problemas de distribución de teclado y clasificación por relevancia de forma nativa.

## Licencia

MIT
