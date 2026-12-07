/**
 * RFC 4180 CSV: comma-separated, fields quoted when they hold a comma, quote, CR or LF, quotes doubled.
 */

/**
 * Spreadsheet apps run a cell that starts with = + - @ (or a tab / CR) as a formula. Text cells that
 * would do that get a leading apostrophe, which spreadsheets hide and `parseCsv` strips back off.
 * Numbers (like -0.5) are left alone.
 */
const FORMULA = /^[=+\-@\t\r]/;
const NUMBER = /^-?\d+(\.\d+)?$/;

export function csvCell(v: string | number | boolean | undefined | null): string {
  if (v === undefined || v === null) return "";
  let s = typeof v === "number" ? (Number.isFinite(v) ? String(v) : "") : String(v);
  if (FORMULA.test(s) && !NUMBER.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Rows to CSV text, CRLF line endings as RFC 4180 asks (Excel and every parser accept them). */
export function toCsv(rows: (string | number | boolean | undefined | null)[][]): string {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/**
 * CSV text to rows of strings. Handles quoted fields with commas, doubled quotes and line breaks, CRLF
 * or LF endings, a UTF-8 BOM, and a missing final newline. Blank lines are skipped. A leading apostrophe
 * added by `csvCell` to defuse a formula is removed again.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false, wasQuoted = false;
  const s = text.replace(/^\uFEFF/, "");
  const endField = () => {
    row.push(unFormula(field));
    field = ""; wasQuoted = false;
  };
  const endRow = () => {
    const blank = !row.length && field === "" && !wasQuoted; // a quoted "" is a real (empty) row
    endField();
    if (!blank) rows.push(row);
    row = [];
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") { quoted = true; wasQuoted = true; }
    else if (c === ",") endField();
    else if (c === "\n") endRow();
    else if (c === "\r") { if (s[i + 1] === "\n") i++; endRow(); }
    else field += c;
  }
  if (field !== "" || row.length || wasQuoted) endRow();
  return rows;
}

const unFormula = (f: string) => (f.length > 1 && f[0] === "'" && FORMULA.test(f.slice(1)) ? f.slice(1) : f);

/** Rows with a header line to objects keyed by lower-cased, trimmed header names. */
export function csvObjects(text: string): Record<string, string>[] {
  const [head, ...rows] = parseCsv(text);
  if (!head) return [];
  const keys = head.map((h) => h.trim().toLowerCase());
  return rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? "").trim()])));
}
