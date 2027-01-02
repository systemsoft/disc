/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/*** `2024-12-31 20:00:00.5`, and with an offset (`-08`, `+05:30`, `-07:52:58`) for a timestamptz ***/
const TIMESTAMP = /^(\d+)-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.(\d+))?(?:([+-])(\d\d)(?::(\d\d))?(?::(\d\d))?)?$/;

/**
 * PostgreSQL's text of a `timestamp` or `timestamptz` as a `Date`. A `timestamp`
 * has no offset and is read as UTC, in which Disc's sessions write one, so it
 * doesn't depend on the host's time zone. ±infinity is ±Infinity.
 *
 * Instead of the driver's decoder, which reads a `timestamp` in the host's time
 * zone, and sets the year of the text as the date's UTC year: a year off near
 * New Year, when the two differ.
 */
export function decodeTimestamp(text: string): Date | number {
  if (text === "infinity" || text === "-infinity")
    return text === "infinity" ? Infinity : -Infinity;

  const match = TIMESTAMP.exec(text);

  if (!match)
    return new Date(text);

  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const ms = Number((match[7] ?? "").slice(0, 3).padEnd(3, "0"));
  const [hours, minutes, seconds] = match.slice(9, 12).map(part => Number(part ?? 0));
  const offset = (hours * 3600 + minutes * 60 + seconds) * (match[8] === "-" ? -1 : 1);

  /*** Set field by field: Date.UTC takes a year below 100 as 19XX ***/
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second - offset, ms);
  return date;
}
