const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DAYS_BACK = 366 * 8; // greater than the longest valid leap-day gap
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function cronField(text: string, min: number, max: number, names?: string[]) {
  const values = new Set<number>();
  const number = (raw: string) => {
    const named = names?.indexOf(raw.toLowerCase()) ?? -1;
    const value = named >= 0 ? named + min : /^\d+$/u.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error("Invalid cron field.");
    return value;
  };
  for (const part of text.split(",")) {
    const pieces = part.split("/");
    if (pieces.length > 2 || pieces[0] === undefined) throw new Error("Invalid cron field.");
    const [range, rawStep] = pieces as [string, string?];
    const step = rawStep === undefined ? 1 : /^\d+$/u.test(rawStep) ? Number(rawStep) : NaN;
    if (!Number.isInteger(step) || step < 1 || step > max - min + 1)
      throw new Error("Invalid cron step.");
    const ends = range.split("-");
    if (ends.length > 2) throw new Error("Invalid cron range.");
    const first = range === "*" ? min : number(ends[0] ?? "");
    const last =
      range === "*" || (ends[1] === undefined && rawStep !== undefined)
        ? max
        : ends[1] === undefined
          ? first
          : number(ends[1]);
    if (last < first) throw new Error("Invalid cron range.");
    for (let value = first; value <= last; value += step) values.add(value);
  }
  return values;
}

/** Last matching five-field cron minute, inclusive, evaluated in UTC. */
export function budgetCycle(
  resetCron: string | undefined,
  now: number,
  projectSchedule = false,
): string | null {
  if (resetCron === undefined) return null;
  if (resetCron.length > 128) throw new Error("Invalid budget reset schedule.");
  const fields = resetCron.trim().split(/\s+/u);
  const [m, h, d, mon, dow] = fields;
  if (
    fields.length !== 5 ||
    m === undefined ||
    h === undefined ||
    d === undefined ||
    mon === undefined ||
    dow === undefined
  )
    throw new Error("Use a five-field UTC cron for budget resets.");
  const minutes = [...cronField(m, 0, 59)].sort((a, b) => b - a);
  const hours = [...cronField(h, 0, 23)].sort((a, b) => b - a);
  const monthDays = cronField(d, 1, 31);
  const months = cronField(mon, 1, 12, MONTHS);
  const weekdays = cronField(dow, 0, 7, WEEKDAYS);
  if (weekdays.has(7)) weekdays.add(0);
  if (projectSchedule && monthDays.size < 31 && weekdays.size - Number(weekdays.has(7)) < 7)
    throw new Error("Restrict either day of month or weekday, not both.");
  const today = Math.floor(now / DAY) * DAY;
  for (let back = 0; back <= DAYS_BACK; back++) {
    const midnight = today - back * DAY;
    const date = new Date(midnight);
    if (!months.has(date.getUTCMonth() + 1)) continue;
    const dom = monthDays.has(date.getUTCDate());
    const week = weekdays.has(date.getUTCDay());
    const dayMatches =
      projectSchedule || d.startsWith("*") || dow.startsWith("*") ? dom && week : dom || week;
    if (!dayMatches) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const at = midnight + (hour * 60 + minute) * MINUTE;
        if (at <= now) return new Date(at).toISOString();
      }
    }
  }
  throw new Error("No matching UTC budget reset date.");
}
