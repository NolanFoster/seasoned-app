/**
 * Returns the YYYY-MM-DD calendar date of `date` in the user's local time zone.
 *
 * Meal plan days are keyed by the calendar day the user sees ("Wednesday,
 * Dec 16"), which is also the date the MCP server and other clients write.
 * `toISOString()` gives the UTC date instead, which is a day ahead in the
 * evening west of UTC (and a day behind early in the morning east of it), so
 * meals landed under the neighbouring day's label.
 *
 * @param {Date} [date]
 * @returns {string}
 */
export function toLocalDateString(date = new Date()) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}
