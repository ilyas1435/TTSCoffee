import path from "node:path";

function decodeUploadedFilename(filename: string): string {
  const utf8 = Buffer.from(filename, "latin1").toString("utf8");
  if (utf8 !== filename && /[\u0600-\u06FF]/.test(utf8)) return utf8;
  return filename;
}

export function resolveUploadTitle(requestedTitle: unknown, originalFilename: string): string {
  const customTitle = typeof requestedTitle === "string" ? requestedTitle.trim() : "";
  if (customTitle) return customTitle;

  const normalizedFilename = decodeUploadedFilename(originalFilename).replace(/\\/g, "/");
  const basename = path.posix.basename(normalizedFilename);
  const extension = path.posix.extname(basename);
  const filenameTitle = extension ? basename.slice(0, -extension.length) : basename;
  return filenameTitle.trim() || basename.trim() || "Untitled";
}

export function resolveTextTitle(requestedTitle: unknown, text: string): string {
  const customTitle = typeof requestedTitle === "string" ? requestedTitle.trim() : "";
  if (customTitle) return customTitle;
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.slice(0, 20) + (clean.length > 20 ? "..." : "");
}

export function prependTitleToSpeech(text: string, title: unknown, enabled: boolean): string {
  const spokenTitle = typeof title === "string" ? title.trim() : "";
  if (!enabled || !spokenTitle) return text;
  const bodyStart = text.trimStart();
  const nextCharacter = bodyStart[spokenTitle.length];
  if (
    bodyStart.startsWith(spokenTitle) &&
    (nextCharacter === undefined || /[\s.!?؟…,:;—–-]/u.test(nextCharacter))
  ) {
    return text;
  }

  const punctuation = /[.!?؟…]$/.test(spokenTitle) ? "" : ".";
  return `${spokenTitle}${punctuation} ${text}`;
}
