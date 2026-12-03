/**
 * CSV for exports people open in Excel or Sheets: quoted where needed, spreadsheet formulas neutralised
 * (a cell starting with = + - @ gets a leading '), UTF-8 with a BOM so Excel reads ₹ and names correctly.
 */
export const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export const toCsv = (header: readonly string[], rows: readonly (readonly unknown[])[]) =>
  `﻿${[header.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\r\n")}\r\n`;
