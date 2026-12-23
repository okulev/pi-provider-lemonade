/**
 * Fork-owned copy of pi-ai's `utils/sanitize-unicode.ts`.
 *
 * Provenance: @earendil-works/pi-ai 1.11.0 (synced 2026-12-23; verified byte-identical to 1.10.0) (upstream unchanged since 1.3.0 — verified against dist on sync), `dist/utils/sanitize-unicode.js`
 * (verbatim). Copied because `convertMessages`
 * (src/pi-ai-compat/convert-messages.ts) needs it and pi-ai does not
 * re-export it from its root entry; owning it lets pi-ai live in
 * `peerDependencies` (avoids the host-provided-packages warning). Synced whenever the
 * @earendil-works/pi-ai devDependency pin moves — the
 * procedure lives in the repository's agent docs.
 * Do not edit the logic here except to mirror an upstream change.
 */

/**
 * Removes unpaired Unicode surrogate characters from a string.
 *
 * Unpaired surrogates (high surrogates 0xD800-0xDBFF without matching low surrogates 0xDC00-0xDFFF,
 * or vice versa) cause JSON serialization errors in many API providers.
 *
 * Valid emoji and other characters outside the Basic Multilingual Plane use properly paired
 * surrogates and will NOT be affected by this function.
 *
 * @param text - The text to sanitize
 * @returns The sanitized text with unpaired surrogates removed
 *
 * @example
 * // Valid emoji (properly paired surrogates) are preserved
 * sanitizeSurrogates("Hello 🙈 World") // => "Hello 🙈 World"
 *
 * // Unpaired high surrogate is removed
 * const unpaired = String.fromCharCode(0xD83D); // high surrogate without low
 * sanitizeSurrogates(`Text ${unpaired} here`) // => "Text  here"
 */
export function sanitizeSurrogates(text: string): string {
	// Replace unpaired high surrogates (0xD800-0xDBFF not followed by low surrogate)
	// Replace unpaired low surrogates (0xDC00-0xDFFF not preceded by high surrogate)
	return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}
