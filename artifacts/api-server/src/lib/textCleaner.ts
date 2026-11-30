export function cleanText(
  text: string,
  opts: { removeTashkeel: boolean; normalizeArabic: boolean; language: string },
): string {
  let t = text;

  if (opts.removeTashkeel || opts.language === "ar") {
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

  return t
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim()
    .replace(/\s{2,}/g, " ");
}
