/** Reject interrupted compiler output even when it starts with a PDF header. */
export function assertCompletePdf(data: Uint8Array): void {
  const decode = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);
  const header = decode(data.subarray(0, 16));
  const tail = decode(data.subarray(Math.max(0, data.length - 4096)));
  const ending = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  const offset = Number(ending?.[1]);
  const xref = decode(data.subarray(offset, offset + 80));
  if (
    !/^%PDF-(?:1\.[0-9]|2\.0)\b/.test(header) ||
    !ending ||
    !Number.isSafeInteger(offset) ||
    offset <= 0 ||
    offset >= data.length ||
    !/^(?:xref\b|\d+\s+\d+\s+obj\b)/.test(xref)
  )
    throw new Error("PDF 文件不完整或交叉引用损坏，不能作为可用译文导入。");
}
