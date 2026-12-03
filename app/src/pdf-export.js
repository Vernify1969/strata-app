export function pdfSafe(value) {
  return String(value).replace(/[^\x20-\x7E]/g, " ").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

export function buildPdf(lines) {
  const items = (lines || []).map(line => pdfSafe(String(line ?? "")));
  const perPage = 42;
  const chunks = [];
  for (let i = 0; i < items.length; i += perPage) chunks.push(items.slice(i, i + perPage));
  if (!chunks.length) chunks.push([""]);

  const pageCount = chunks.length;
  const fontNum = 3 + pageCount * 2;
  const bodies = new Array(fontNum);

  const kids = [];
  for (let p = 0; p < pageCount; p += 1) {
    const pageNum = 3 + p * 2;
    const contentNum = pageNum + 1;
    kids.push(`${pageNum} 0 R`);
    const text = chunks[p].map((line, index) => `BT /F1 11 Tf 50 ${800 - index * 16} Td (${line}) Tj ET`).join("\n");
    bodies[contentNum - 1] = `<< /Length ${text.length} >> stream\n${text}\nendstream`;
    bodies[pageNum - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${contentNum} 0 R /Resources << /Font << /F1 ${fontNum} 0 R >> >> >>`;
  }

  bodies[0] = `<< /Type /Catalog /Pages 2 0 R >>`;
  bodies[1] = `<< /Type /Pages /Count ${pageCount} /Kids [${kids.join(" ")}] >>`;
  bodies[fontNum - 1] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`;

  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 0; i < fontNum; i += 1) {
    offsets.push(out.length);
    out += `${i + 1} 0 obj ${bodies[i]} endobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${fontNum + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= fontNum; i += 1) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  out += `trailer << /Size ${fontNum + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out);
}

export function sendPdf(res, lines, filename) {
  res.setHeader("Content-Type", "application/pdf");
  if (filename) res.setHeader("Content-Disposition", `inline; filename="${filename.replace(/"/g, "")}"`);
  res.send(buildPdf(lines));
}