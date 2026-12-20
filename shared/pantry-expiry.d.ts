export type PantryExpiryLocation = 'fridge' | 'freezer' | 'pantry' | 'other';

/** Typical days an item of this name lasts in this location; null when shelf-stable or unclear. */
export function defaultShelfLifeDays(name: unknown, location?: string | null): number | null;

export function toIsoDate(date: Date): string;

/** Calendar-day arithmetic on a `YYYY-MM-DD` date; null for an invalid date. */
export function addDaysToIsoDate(isoDate: string, days: number): string | null;

/** Estimated `YYYY-MM-DD` expiry for a new item, or null when it should not get one. */
export function defaultPantryExpiry(input?: {
  name?: unknown;
  location?: string | null;
  /** The user's calendar date (`YYYY-MM-DD`); defaults to today in UTC. */
  today?: string;
}): string | null;

/** The explicit date when given, otherwise the estimate; `estimated` says which one came back. */
export function resolvePantryExpiry(input?: {
  explicit?: unknown;
  name?: unknown;
  location?: string | null;
  today?: string;
}): { expires_on: string | null; estimated: boolean };
