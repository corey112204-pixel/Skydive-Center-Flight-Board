export const REPORT_TIME_ZONE = "America/New_York";

export function assertIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || "")))
    throw Error("start must be YYYY-MM-DD");
  const [year, month, day] = String(value).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    throw Error("start must be a real calendar date");
  return String(value);
}

export function addCalendarDays(isoDate, days) {
  const date = new Date(`${assertIsoDate(isoDate)}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function calendarDateInTimeZone(now = new Date(), timeZone = REPORT_TIME_ZONE) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const value = (type) => parts.find((part) => part.type === type)?.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

export function weekContaining(isoDate) {
  const date = assertIsoDate(isoDate);
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const mondayOffset = weekday === 0 ? -6 : 1 - weekday;
  const start = addCalendarDays(date, mondayOffset);
  return { start, end: addCalendarDays(start, 6) };
}

export function mostRecentCompleteWeek(now = new Date(), timeZone = REPORT_TIME_ZONE) {
  const today = calendarDateInTimeZone(now, timeZone);
  const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
  const daysSincePreviousSunday = weekday === 0 ? 7 : weekday;
  const end = addCalendarDays(today, -daysSincePreviousSunday);
  return { start: addCalendarDays(end, -6), end, time_zone: timeZone };
}
