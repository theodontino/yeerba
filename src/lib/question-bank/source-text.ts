// Keep the source typography intact. Only normalize whitespace and separate real numbered subparts.
export const cleanText = (s: string) =>
  s
    .replace(/[\u2e80-\u2fdf\uf900-\ufaff]/gu, (c) => c.normalize("NFKC"))
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200b\ufeff\u00ad]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
