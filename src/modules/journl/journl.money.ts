/**
 * Money and dates for JournL figures. JournL sends amounts as decimal strings; sums are done in integer paise
 * (bigint), never floating point. Business dates are IST `YYYY-MM-DD`; the financial year runs April–March.
 */

export function toPaise(s: string | number | null | undefined): bigint {
  if (s == null || s === "") return 0n;
  const str = String(s).trim();
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(str);
  if (!m) throw new Error(`Not a money amount: ${str}`);
  const [, sign, whole, frac = ""] = m;
  // Round half away from zero at the third decimal (JournL sends 2 decimals; this only guards odd inputs).
  const f = (frac + "000").slice(0, 3);
  let p = BigInt(whole || "0") * 100n + BigInt(f.slice(0, 2));
  if (Number(f[2]) >= 5) p += 1n;
  return sign === "-" ? -p : p;
}

export function fromPaise(p: bigint): string {
  const neg = p < 0n;
  const a = neg ? -p : p;
  const s = `${a / 100n}.${String(a % 100n).padStart(2, "0")}`;
  return neg && a !== 0n ? `-${s}` : s;
}

export const sumPaise = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

const pad = (n: number) => String(n).padStart(2, "0");
const parts = (d: string) => d.split("-").map(Number) as [number, number, number];

export function addDays(date: string, n: number): string {
  const [y, m, d] = parts(date);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** Last day of the month containing `date`. */
export function monthEnd(date: string): string {
  const [y, m] = parts(date);
  const t = new Date(Date.UTC(y, m, 0));
  return `${y}-${pad(m)}-${pad(t.getUTCDate())}`;
}

export const monthStart = (date: string) => `${date.slice(0, 7)}-01`;

/** Start of the April–March financial year containing `date`. */
export function fyStart(date: string): string {
  const [y, m] = parts(date);
  return `${m >= 4 ? y : y - 1}-04-01`;
}

/** Month-ends from the month of `from` to the month of `to`, inclusive. */
export function monthEnds(from: string, to: string): string[] {
  const out: string[] = [];
  let cur = monthEnd(from);
  const last = monthEnd(to);
  while (cur <= last) {
    out.push(cur);
    cur = monthEnd(addDays(cur, 1));
  }
  return out;
}

/** Today's date in India (IST, UTC+5:30). */
export function todayIst(now = new Date()): string {
  const t = new Date(now.getTime() + 330 * 60_000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
