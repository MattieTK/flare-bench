/**
 * Cron expressions as Cloudflare's Cron Triggers read them, so that the
 * harness can fire a build's triggers when the platform would.
 *
 * The local runtime never fires one by itself: a scheduled handler runs
 * locally only when something asks for it. A build that relies on a trigger
 * (to flush, to sweep, to restart work an alarm lost) would be graded as if
 * its trigger never ran, which is a different app from the one deployed.
 *
 * The dialect, from the platform's documentation: five fields (minute, hour,
 * day of month, month, day of week), in UTC. Days of the week run from
 * 1 = Sunday to 7 = Saturday, which is not what most cron implementations
 * do, and months and days take three-letter names in any case. Every field
 * takes `*`, lists, ranges and steps; the day of month also takes `L` (the
 * last day), `LW` (the last weekday) and `15W` (the weekday nearest the
 * 15th); the day of week also takes `6L` (the last Friday) and `6#2` (the
 * second Friday).
 *
 * One thing is assumed and not documented: when both the day of month and
 * the day of week are restricted, a time matches if either does, as in
 * classic cron.
 */

export interface CronSchedule {
  /** The expression as written, which is what a scheduled handler is told. */
  expr: string;
  /** Whether a trigger with this schedule fires in the minute that contains `atMs`. */
  matches(atMs: number): boolean;
}

export type CronParse = { ok: true; schedule: CronSchedule } | { ok: false; error: string };

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** What a day has to be for a day field to match it. */
interface Day {
  /** Day of the month, 1 to 31. */
  date: number;
  /** Day of the week, 1 = Sunday to 7 = Saturday. */
  weekday: number;
  /** How many days the month has. */
  daysInMonth: number;
}

type DayTest = (day: Day) => boolean;

class CronError extends Error {}

function number(raw: string, names: string[] | null, nameBase: number, field: string): number {
  if (/^\d{1,2}$/.test(raw)) return Number(raw);
  const named = names ? names.indexOf(raw.toLowerCase()) : -1;
  if (named < 0) throw new CronError(`"${raw}" is not a value for the ${field}`);
  return named + nameBase;
}

/** The values one item of a list stands for: everything, one value, a range, or any of those by steps. */
function values(item: string, min: number, max: number, names: string[] | null, field: string): number[] {
  const [range, stepRaw, extra] = item.split("/");
  if (extra !== undefined || range === "") throw new CronError(`"${item}" is not understood in the ${field}`);
  const step = stepRaw === undefined ? 1 : /^\d{1,3}$/.test(stepRaw) ? Number(stepRaw) : NaN;
  if (!Number.isInteger(step) || step < 1) throw new CronError(`"${item}" has a step that is not a whole number above zero`);
  let from: number;
  let to: number;
  if (range === "*") {
    from = min;
    to = max;
  } else {
    const [a, b, more] = range.split("-");
    if (more !== undefined) throw new CronError(`"${item}" is not understood in the ${field}`);
    from = number(a, names, min, field);
    // `3/2` is every second value from 3 to the end, as `3-max/2`.
    to = b === undefined ? (stepRaw === undefined ? from : max) : number(b, names, min, field);
  }
  if (from < min || to > max || from > to) {
    throw new CronError(`"${item}" is outside ${min} to ${max}, the range of the ${field}`);
  }
  const out: number[] = [];
  for (let v = from; v <= to; v += step) out.push(v);
  return out;
}

function plain(field: string, min: number, max: number, names: string[] | null, label: string): Set<number> {
  const set = new Set<number>();
  for (const item of field.split(",")) for (const v of values(item, min, max, names, label)) set.add(v);
  return set;
}

const isWeekday = (weekday: number) => weekday >= 2 && weekday <= 6;

/** The weekday of another date in the same month, from one day whose weekday is known. */
const weekdayOf = (day: Day, date: number) => ((((day.weekday - 1 + (date - day.date)) % 7) + 7) % 7) + 1;

/** The date of the working day nearest `target`, without leaving the month. */
function nearestWeekday(day: Day, target: number): number {
  const date = Math.min(target, day.daysInMonth);
  const weekday = weekdayOf(day, date);
  if (weekday === 7) return date > 1 ? date - 1 : date + 2; // Saturday: the Friday before, or the Monday after the 1st
  if (weekday === 1) return date < day.daysInMonth ? date + 1 : date - 2; // Sunday: the Monday after, or the Friday before the last
  return date;
}

function dayOfMonth(field: string): DayTest {
  const tests: DayTest[] = [];
  const dates = new Set<number>();
  for (const item of field.split(",")) {
    const upper = item.toUpperCase();
    if (upper === "L") tests.push((d) => d.date === d.daysInMonth);
    else if (upper === "LW") tests.push((d) => d.date === nearestWeekdayBefore(d));
    else if (/^\d{1,2}W$/.test(upper)) {
      const target = Number(upper.slice(0, -1));
      if (target < 1 || target > 31) throw new CronError(`"${item}" is outside 1 to 31, the range of the day of the month`);
      tests.push((d) => d.date === nearestWeekday(d, target));
    } else for (const v of values(item, 1, 31, null, "day of the month")) dates.add(v);
  }
  return (d) => dates.has(d.date) || tests.some((t) => t(d));
}

/** The date of the month's last working day. */
function nearestWeekdayBefore(day: Day): number {
  let date = day.daysInMonth;
  while (!isWeekday(weekdayOf(day, date))) date -= 1;
  return date;
}

function dayOfWeek(field: string): DayTest {
  const tests: DayTest[] = [];
  const weekdays = new Set<number>();
  for (const item of field.split(",")) {
    const last = /^([A-Za-z]{3}|\d)L$/i.exec(item);
    const nth = /^([A-Za-z]{3}|\d)#(\d)$/.exec(item);
    if (last) {
      const weekday = number(last[1], DAYS, 1, "day of the week");
      if (weekday < 1 || weekday > 7) throw new CronError(`"${item}" is outside 1 to 7, the range of the day of the week`);
      tests.push((d) => d.weekday === weekday && d.date + 7 > d.daysInMonth);
    } else if (nth) {
      const weekday = number(nth[1], DAYS, 1, "day of the week");
      const n = Number(nth[2]);
      if (weekday < 1 || weekday > 7 || n < 1 || n > 5) throw new CronError(`"${item}" is not a day of the week and a count from 1 to 5`);
      tests.push((d) => d.weekday === weekday && Math.ceil(d.date / 7) === n);
    } else for (const v of values(item, 1, 7, DAYS, "day of the week")) weekdays.add(v);
  }
  return (d) => weekdays.has(d.weekday) || tests.some((t) => t(d));
}

const unrestricted = (field: string) => field === "*" || field === "?";

/** Reads a cron expression. One this does not understand is an error with the reason, and is never guessed at. */
export function parseCron(expr: string): CronParse {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    return { ok: false, error: `a cron expression has five fields and "${expr}" has ${expr.trim() === "" ? 0 : fields.length}` };
  }
  try {
    const [minuteField, hourField, domField, monthField, dowField] = fields;
    const minutes = plain(minuteField, 0, 59, null, "minute");
    const hours = plain(hourField, 0, 23, null, "hour");
    const months = plain(monthField, 1, 12, MONTHS, "month");
    const anyDate = unrestricted(domField);
    const anyWeekday = unrestricted(dowField);
    const onDate = anyDate ? null : dayOfMonth(domField);
    const onWeekday = anyWeekday ? null : dayOfWeek(dowField);
    const matches = (atMs: number): boolean => {
      const at = new Date(atMs);
      if (!minutes.has(at.getUTCMinutes()) || !hours.has(at.getUTCHours()) || !months.has(at.getUTCMonth() + 1)) return false;
      if (!onDate && !onWeekday) return true;
      const day: Day = {
        date: at.getUTCDate(),
        weekday: at.getUTCDay() + 1,
        daysInMonth: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate(),
      };
      // Either, when both are restricted.
      return Boolean(onDate?.(day)) || Boolean(onWeekday?.(day));
    };
    return { ok: true, schedule: { expr, matches } };
  } catch (err) {
    if (err instanceof CronError) return { ok: false, error: err.message };
    throw err;
  }
}

const MINUTE_MS = 60_000;

/** The start of the minute that contains `atMs`. */
export const minuteStart = (atMs: number) => Math.floor(atMs / MINUTE_MS) * MINUTE_MS;

/**
 * The first minute after `afterMs` in which the schedule fires, or null when
 * there is none within `withinMinutes` (a year and a day by default, which
 * every expression that can fire does within).
 */
export function nextCronTime(schedule: CronSchedule, afterMs: number, withinMinutes = 367 * 24 * 60): number | null {
  let at = minuteStart(afterMs) + MINUTE_MS;
  for (let i = 0; i < withinMinutes; i += 1, at += MINUTE_MS) if (schedule.matches(at)) return at;
  return null;
}

/** A cron trigger a build declares. */
export interface ScheduledTrigger {
  worker: string;
  cron: string;
}

/** One time the harness fired a trigger. */
export interface CronFire extends ScheduledTrigger {
  /** The minute it was fired for, which is what the handler is given as its scheduled time. */
  scheduledTime: number;
  /** Whether the handler ran and finished without throwing. */
  ok: boolean;
  /** What the runtime said of the invocation: "ok", "exception", or why it could not be made. */
  outcome: string;
}

/** What the harness did with a build's cron triggers while it served the build. */
export interface CronRecord {
  triggers: ScheduledTrigger[];
  /** Triggers whose expression the harness could not read. They were never fired. */
  notUnderstood: Array<ScheduledTrigger & { error: string }>;
  fired: number;
  /** Of `fired`, how many did not end "ok". */
  failed: number;
  /** What the runtime said of those, each different answer once, the first five. */
  failures: string[];
}

/** A record with nothing in it yet. */
export const emptyCronRecord = (): CronRecord => ({ triggers: [], notUnderstood: [], fired: 0, failed: 0, failures: [] });

/** One line for a log or a report. */
export function describeCron(record: CronRecord): string {
  if (record.triggers.length === 0) return "No cron triggers.";
  const list = [...new Set(record.triggers.map((t) => `\`${t.cron}\``))].join(", ");
  const parts = [`Cron triggers ${list}: fired ${record.fired} time${record.fired === 1 ? "" : "s"}`];
  if (record.failed > 0) parts.push(`${record.failed} did not end ok${record.failures.length > 0 ? ` (${record.failures.join("; ")})` : ""}`);
  if (record.notUnderstood.length > 0) {
    parts.push(`never fired, because not understood: ${record.notUnderstood.map((t) => `\`${t.cron}\` (${t.error})`).join("; ")}`);
  }
  return `${parts.join("; ")}.`;
}
