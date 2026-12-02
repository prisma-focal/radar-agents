export const TZ = 'Europe/Lisbon';

/** YYYY-MM-DD of `d` in Lisbon. */
export function lisbonDate(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** ISO week id `YYYY-wNN` (the contract's run id) for a calendar day string. */
export function isoWeekId(day: string): string {
  const [y, m, dd] = day.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1, dd));
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-w${String(week).padStart(2, '0')}`;
}

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

/** The Friday on or after `day` (an issue's go-live date). */
export function fridayOnOrAfter(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return addDays(day, (5 - dow + 7) % 7);
}

/** Monday of the ISO week containing `day`. */
export function mondayOf(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7;
  return addDays(day, 1 - dow);
}

export const currentRunId = (now = new Date()) => isoWeekId(lisbonDate(now));
export const nextRunId = (now = new Date()) => isoWeekId(addDays(lisbonDate(now), 7));
