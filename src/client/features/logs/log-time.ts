const sameLocalDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** A log entry's local clock time, "22:34:59", with the date in front when it is not from today: "Dec 1, 22:34:59". */
export function logClockTime(iso: string, locale: string, now: Date = new Date()): string {
  const at = new Date(iso);
  const time = { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" } as const;
  const options: Intl.DateTimeFormatOptions = sameLocalDay(at, now)
    ? time
    : { month: "short", day: "numeric", ...time };
  return new Intl.DateTimeFormat(locale, options).format(at);
}
