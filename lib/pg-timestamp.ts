/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/*** `2024-12-31 20:00:00.5`, and with an offset (`-08`, `+05:30`, `-07:52:58`) for a timestamptz ***/
const TIMESTAMP = /^(\d+)-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.(\d+))?(?:([+-])(\d\d)(?::(\d\d))?(?::(\d\d))?)?$/;

/**
 * PostgreSQL's text of a `timestamp` or `timestamptz` as a `Date`: the first in
 * the host's time zone, so its local fields are the stored ones, the second the
 * instant. ±infinity is ±Infinity.
 *
 * Instead of the driver's decoder, which sets the year of the text as the
 * date's UTC year: a year off near New Year, when the two differ.
 */
export function decodeTimestamp(text: string): Date | number {
  if (text === "infinity" || text === "-infinity")
    return text === "infinity" ? Infinity : -Infinity;

  const match = TIMESTAMP.exec(text);

  if (!match)
    return new Date(text);

  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const ms = Number((match[7] ?? "").slice(0, 3).padEnd(3, "0"));
  const date = new Date(0);

  /*** Set field by field: the Date constructor takes a year below 100 as 19XX ***/
  if (match[8] === undefined) {
    date.setFullYear(year, month - 1, day);
    date.setHours(hour, minute, second, ms);
    return date;
  }

  const [hours, minutes, seconds] = match.slice(9, 12).map(part => Number(part ?? 0));
  const offset = (hours * 3600 + minutes * 60 + seconds) * (match[8] === "-" ? -1 : 1);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second - offset, ms);
  return date;
}
