import { TransliterationUtils } from './transliteration-utils';

/** Default maximum accepted query length in characters (#C9) */
export const DEFAULT_MAX_QUERY_LENGTH = 256;

export class QueryProcessor {
    /**
     * Normalize query: lowercase, trim, remove redundant punctuation
     */
    static normalize(query: string): string {
        return query
            .toLowerCase()
            .trim()
            .replace(/[.,!?;:]+$/, '') // Remove trailing punctuation
            .replace(/\s+/g, ' ');      // Collapse multiple spaces
    }

    /** Pre-computed layout map EN → RU (allocated once) */
    private static readonly layoutMap: Record<string, string> = (() => {
        const en = "qwertyuiop[]asdfghjkl;'zxcvbnm,./QWERTYUIOP{}ASDFGHJKL:\"ZXCVBNM<>?".split('');
        const ru = "йцукенгшщзхъфывапролджэячсмитьбю.ЙЦУКЕНГШЩЗХЪФЫВАПРОЛДЖЭЯЧСМИТЬБЮ,".split('');
        const m: Record<string, string> = {};
        en.forEach((c, i) => m[c] = ru[i]);
        return m;
    })();

    /**
     * Convert English keyboard layout to Russian (Smart Layout Fallback)
     */
    static convertLayout(query: string): string {
        return query.split('').map(c => this.layoutMap[c] || c).join('');
    }

    /**
     * Transliterate Cyrillic characters to their Latin equivalents using ISO 9:1995.
     * Useful for cross-language matching (e.g. searching "рамадан" against "ramadan")
     */
    static transliterate(text: string): string {
        return TransliterationUtils.transliterate(text);
    }

    /**
     * Basic validation for search queries
     */
    static validate(query: string, maxLength: number = DEFAULT_MAX_QUERY_LENGTH): { valid: boolean; reason?: string } {
        if (!query) return { valid: false, reason: 'empty' };
        if (query.trim().length < 2) return { valid: false, reason: 'too_short' };
        // (#C9) Reject pathologically long queries before they turn into a multi-MB ILIKE
        // pattern, a giant cache key, or an oversized parameter payload.
        if (query.length > maxLength) return { valid: false, reason: 'too_long' };

        // Check for at least one alphanumeric character (including Arabic/Cyrillic)
        if (!/[а-яА-ЯёЁa-zA-Z0-9\u0600-\u06FF]/.test(query)) {
            return { valid: false, reason: 'no_valid_chars' };
        }
        
        return { valid: true };
    }
}
