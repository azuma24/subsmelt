const DAY_MS = 86_400_000;

const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY_MS;

/**
 * How much older than its rounded date a video can be. YouTube floors "N units
 * ago", showing days under a week, weeks under a month, months under a year,
 * then years, so the real date lies within one step before the rounded one.
 * yt-dlp dates "4 weeks ago" and, in March, "1 month ago" both 28 days back,
 * so the month step starts there.
 */
function roundingStepDays(ageDays: number): number {
  if (ageDays < 7) return 1;
  if (ageDays < 28) return 7;
  if (ageDays < 365) return 31;
  return 366;
}

/**
 * True when a rounded publish date could fall on either side of the cutoff.
 * yt-dlp rounds "now minus N units" to the nearest day, so a listing taken
 * after 12:00 UTC reads a day late; a day of slack the other way covers time zones.
 */
export function needsExactDate(publishedAt: string | null, cutoff: string, today: string): boolean {
  if (!publishedAt) return true;
  const published = dayNumber(publishedAt);
  const limit = dayNumber(cutoff);
  const step = roundingStepDays(dayNumber(today) - published);
  return published + 1 >= limit && published - step - 1 < limit;
}
