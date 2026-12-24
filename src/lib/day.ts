// Deadlines and due dates are days ("2026-12-31"), not moments. `new Date` reads one as midnight UTC,
// which is still the day before in the Americas, so a day is always shown and compared as written.

/** "2026-12-31" as "12/31/2026", or as the options say, whatever the reader's time zone. */
export const showDay = (day: string, options: Intl.DateTimeFormatOptions = {}, locale?: string) =>
  new Date(day).toLocaleDateString(locale, { ...options, timeZone: 'UTC' });

/** The day it is where the reader is, or the day of a local date, as "2026-12-31". */
export const localDay = (date = new Date()) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/** Whether the day is over for the reader: something due today isn't late yet. */
export const isPast = (day: string) => day < localDay();
