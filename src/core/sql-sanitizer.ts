/**
 * SqlSanitizer — Utilities for safely embedding identifiers in SQL.
 *
 * PostgreSQL does not allow parameterized placeholders for table names,
 * column names, or language strings. These must be validated and quoted
 * before being embedded into SQL strings.
 */

/** Regex for valid SQL identifiers: letters, digits, underscores, dots (schema.table) */
const IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;

/**
 * Maps ISO 639-1 language codes -- the public contract for `SearchOptions.language`
 * used throughout the engine (e.g. the RU-specific layout/transliteration fallbacks in
 * hybridSearch check `language === 'ru'`) -- to PostgreSQL's built-in text search
 * configuration names. Before this mapping existed, `validateLanguage` only recognized
 * full PG config names ('russian', 'english', ...), so passing the ISO code 'ru' never
 * matched the allowlist and silently fell back to English stemming for every RU search
 * that went through FTS (#E1).
 */
const ISO_TO_PG_TS_CONFIG: ReadonlyMap<string, string> = new Map([
  ['ar', 'arabic'],
  ['hy', 'armenian'],
  ['eu', 'basque'],
  ['ca', 'catalan'],
  ['da', 'danish'],
  ['nl', 'dutch'],
  ['en', 'english'],
  ['fi', 'finnish'],
  ['fr', 'french'],
  ['de', 'german'],
  ['el', 'greek'],
  ['hi', 'hindi'],
  ['hu', 'hungarian'],
  ['id', 'indonesian'],
  ['ga', 'irish'],
  ['it', 'italian'],
  ['lt', 'lithuanian'],
  ['ne', 'nepali'],
  ['no', 'norwegian'],
  ['pt', 'portuguese'],
  ['ro', 'romanian'],
  ['ru', 'russian'],
  ['sr', 'serbian'],
  ['es', 'spanish'],
  ['sv', 'swedish'],
  ['ta', 'tamil'],
  ['tr', 'turkish'],
  ['yi', 'yiddish'],
]);

/** Allowed PostgreSQL FTS language names (from pg_catalog.pg_ts_config) */
const ALLOWED_LANGUAGES: ReadonlySet<string> = new Set([
  "simple",
  "arabic",
  "armenian",
  "basque",
  "catalan",
  "danish",
  "dutch",
  "english",
  "finnish",
  "french",
  "german",
  "greek",
  "hindi",
  "hungarian",
  "indonesian",
  "irish",
  "italian",
  "lithuanian",
  "nepali",
  "norwegian",
  "portuguese",
  "romanian",
  "russian",
  "serbian",
  "spanish",
  "swedish",
  "tamil",
  "turkish",
  "yiddish",
]);

export class SqlInjectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqlInjectionError";
  }
}

export class SqlSanitizer {
  /**
   * Validates that an identifier is safe to embed in SQL.
   * Throws `SqlInjectionError` if validation fails.
   *
   * @param name - The identifier to validate (table name, column name, etc.)
   * @param label - Human-readable label for error messages (e.g. "tableName")
   */
  static validateIdentifier(name: string, label = "identifier"): void {
    if (!name || typeof name !== "string") {
      throw new SqlInjectionError(`${label} must be a non-empty string`);
    }
    if (!IDENTIFIER_REGEX.test(name)) {
      throw new SqlInjectionError(
        `Invalid ${label}: "${name}". Only letters, digits, underscores, and dots are allowed.`,
      );
    }
  }

  /**
   * Validates and returns a double-quoted SQL identifier.
   * Prevents ambiguity with reserved words and injection via identifier names.
   *
   * @param name - The identifier to quote
   * @param label - Human-readable label for error messages
   */
  static quoteIdentifier(name: string, label = "identifier"): string {
    SqlSanitizer.validateIdentifier(name, label);
    // Dots are for schema-qualified names (e.g. public.users) — split and quote each part
    return name
      .split(".")
      .map((part) => `"${part}"`)
      .join(".");
  }

  /**
   * Validates all identifiers in an array (e.g. searchColumns).
   */
  static validateIdentifiers(names: string[], label = "column"): void {
    for (const name of names) {
      SqlSanitizer.validateIdentifier(name, label);
    }
  }

  /**
   * Resolves the PostgreSQL text search configuration to use for FTS, from the public
   * `SearchOptions.language` value.
   *
   * Accepts either an ISO 639-1 code (the documented contract -- 'ru', 'en', 'ar', ...;
   * matches what the RU-specific fallbacks in hybridSearch and most i18n libraries use)
   * or, for backward compatibility, a PostgreSQL ts_config name passed directly
   * ('russian', 'english', ...). Falls back to 'english' if neither matches (#E1: this
   * used to be the ONLY path, since 'ru' never matched the old PG-name-only allowlist --
   * meaning RU searches always silently stemmed as English).
   *
   * @param language - ISO code or PG config name from SearchOptions.language
   * @param onFallback - Optional callback invoked with the unrecognized input when
   * falling back to 'english', so callers with a logger can surface it instead of the
   * failure being invisible.
   * @returns A PostgreSQL text search configuration name safe to embed in SQL
   */
  static validateLanguage(language: string | undefined, onFallback?: (input: string) => void): string {
    const raw = (language || "en").toLowerCase().trim();

    const mapped = ISO_TO_PG_TS_CONFIG.get(raw);
    if (mapped) return mapped;

    if (ALLOWED_LANGUAGES.has(raw)) return raw;

    onFallback?.(raw);
    return "english";
  }
}
