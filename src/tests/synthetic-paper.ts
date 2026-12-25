function encodePdfHexUtf16(text: string): string {
  const bytes: number[] = [];
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    bytes.push((code >> 8) & 0xff, code & 0xff);
  }
  return `<${Buffer.from(bytes).toString("hex")}>`;
}

export function buildTestPdf(pages: Array<Array<{ x: number; y: number; text: string }>>): Buffer {
  // Build a Type0 + Identity-H + ToUnicode CMap PDF so CJK & ASCII text round-trip through pdfjs-dist.
  const chars = new Set<number>();
  for (const p of pages) {
    for (const ln of p) {
      for (const ch of ln.text) chars.add(ch.charCodeAt(0));
    }
  }
  const bfEntries = [...chars]
    .sort((a, b) => a - b)
    .map((code) => {
      const hex = code.toString(16).padStart(4, "0");
      return `<${hex}> <${hex}>`;
    });
  const cmap = [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Adobe-Identity-UCS def",
    "/CMapType 2 def",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
    `${bfEntries.length} beginbfchar`,
    ...bfEntries,
    "endbfchar",
    "endcmap CMapName currentdict /CMap defineresource pop end end",
  ].join("\n");

  const objects: string[] = [];
  const pageObjNums: number[] = [];
  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Font Type0, Obj 4: ToUnicode, Obj 5: CIDFont
  const pageBaseObj = 6;
  for (let i = 0; i < pages.length; i += 1) {
    pageObjNums.push(pageBaseObj + i * 2);
  }
  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pages.length} >>\nendobj\n`);
  objects.push(`3 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /CustomFont /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 4 0 R >>\nendobj\n`);
  objects.push(`4 0 obj\n<< /Length ${Buffer.byteLength(cmap, "utf8")} >>\nstream\n${cmap}\nendstream\nendobj\n`);
  objects.push(`5 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /CustomFont /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 500 >>\nendobj\n`);

  for (let i = 0; i < pages.length; i += 1) {
    const pObj = pageBaseObj + i * 2;
    const cObj = pObj + 1;
    const ops = pages[i]
      .map((ln) => `BT /F1 12 Tf 1 0 0 1 ${ln.x} ${ln.y} Tm ${encodePdfHexUtf16(ln.text)} Tj ET`)
      .join("\n");
    objects.push(`${pObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ${cObj} 0 R >>\nendobj\n`);
    objects.push(`${cObj} 0 obj\n<< /Length ${Buffer.byteLength(ops, "utf8")} >>\nstream\n${ops}\nendstream\nendobj\n`);
  }

  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, "utf8"));
    out += obj;
  }
  const xrefOffset = Buffer.byteLength(out, "utf8");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, "utf8");
}
