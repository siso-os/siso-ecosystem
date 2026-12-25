// Calendar dates as validated "YYYY-MM-DD" strings. Pure: no wall clock, no time zone.

declare const dateBrand: unique symbol;
export type IsoDate = string & { readonly [dateBrand]: "IsoDate" };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const daysIn = (y: number, m: number): number => {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
};

export function isIsoDate(v: unknown): v is IsoDate {
  if (typeof v !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m === null) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn(y, mo);
}

/** "2026-11-03" -> "3 Nov 2026". */
export function formatIsoDate(d: IsoDate): string {
  const [y = "", mo = "1", day = "1"] = d.split("-");
  return `${Number(day)} ${MONTHS[Number(mo) - 1] ?? ""} ${y}`;
}

/** A bucket key as people write it: "2026-11" -> "Nov 2026", "2026-11-03" -> "3 Nov 2026", "2026" -> "2026". */
export function formatPeriod(key: string): string {
  if (isIsoDate(key)) return formatIsoDate(key);
  const m = /^(\d{4})-(\d{2})$/.exec(key);
  return m === null ? key : `${MONTHS[Number(m[2]) - 1] ?? ""} ${m[1] ?? ""}`;
}

/** The bucket key of a date for a period rollup. */
export function periodOf(d: IsoDate, period: "day" | "month" | "year"): string {
  if (period === "day") return d;
  return period === "month" ? d.slice(0, 7) : d.slice(0, 4);
}
