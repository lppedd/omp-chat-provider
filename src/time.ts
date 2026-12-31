/**
 * Writes the date without the year, such as "Dec 25".
 */
const date = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });

/**
 * Writes the time on a 24-hour clock, such as "09:05". `h23` makes midnight 00:00, not 24:00.
 */
const clock = new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/**
 * Writes the time zone as an offset, such as "GMT+1". It adds the date, so only that part
 * of the result is used.
 */
const zoneName = new Intl.DateTimeFormat("en", { timeZoneName: "shortOffset" });

/**
 * A point in time, such as "Dec 25, 20:45". The date is always there, even for today,
 * because the text can stay on screen until the next day.
 *
 * The year is only added if it isn't the current one, such as for the end of credits that
 * are valid for 12 months:
 *
 * ```
 * Dec 25 '27, 20:45
 * ```
 *
 * The time zone is only added if it differs from the current one, such as "Mar 30, 09:00
 * GMT+2" in winter. Whoever shows a time therefore also has to show `timeZone()` once.
 */
export function moment(time: number, now: number = Date.now()): string {
  const zone = timeZone(time);
  const year = new Date(time).getFullYear();
  // Only the last two digits, because long times make the names of limits wrap in the tooltip.
  const shownYear = year === new Date(now).getFullYear() ? "" : ` '${String(year).slice(-2)}`;
  const shownZone = zone === timeZone(now) ? "" : ` ${zone}`;
  return `${date.format(time)}${shownYear}, ${clock.format(time)}${shownZone}`;
}

/**
 * The time zone at a point in time, such as "GMT+1". It changes with daylight saving time.
 * It is the zone of the computer that the extension runs on, which in a remote window is
 * the remote one.
 */
export function timeZone(time: number = Date.now()): string {
  const parts = zoneName.formatToParts(time);
  return parts.find((part) => part.type === "timeZoneName")?.value ?? "";
}
