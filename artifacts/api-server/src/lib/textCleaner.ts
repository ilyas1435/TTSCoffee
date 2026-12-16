export function cleanText(
  text: string,
  opts: {
    removeTashkeel: boolean;
    normalizeArabic: boolean;
    language: string;
    /** When true, every newline (LF / CR / CRLF) is replaced with a space
     *  so TTS engines do not pause at line breaks. */
    replaceNewlinesWithSpace?: boolean;
  },
): string {
  let t = text;

  if (opts.replaceNewlinesWithSpace) {
    // Replace every newline (CRLF, CR, LF) with a space so the TTS
    // engine does not insert pauses at line breaks.
    t = t.replace(/\r\n|\r|\n/g, " ");
  }

  if (opts.removeTashkeel) {
    t = t.replace(/[\u064B-\u065F\u0670]/g, "");
  }

  if (opts.language === "ar") {
    t = t.replace(/ـ/g, "");
    t = t.replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, "");

    // Keep English and other Unicode text intact in Arabic books.
    t = t.replace(/[^\p{L}\p{N}\p{M}\p{Z}\p{P}\p{S}\n]/gu, "");

    // Only normalize Arabic punctuation; don't rewrite English punctuation
    // such as decimal points, apostrophes, abbreviations, or URLs.
    t = t
      .replace(/([،؛؟]){2,}/g, "$1")
      .replace(/\s+([،؛؟])/g, "$1")
      .replace(/([،؛؟])\s*/g, "$1 ");
  }

  if (opts.replaceNewlinesWithSpace) {
    return t.replace(/\s{2,}/g, " ").trim();
  }

  return t
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim()
    .replace(/\s{2,}/g, " ");
}
