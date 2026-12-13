const CALENDAR_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Formats a Date to a canonical 10-character YYYY-MM-DD calendar date in UTC.
 */
export function formatCalendarDateUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Normalizes a calendar date input (YYYY-MM-DD or ISO timestamp) into a strict
 * 10-character YYYY-MM-DD string so lexicographical SQL range queries are exact.
 */
export function normalizeCalendarDate(
  raw: string | null | undefined,
  fallbackDate: Date,
): string {
  if (raw) {
    const trimmed = raw.trim();
    if (CALENDAR_DATE_REGEX.test(trimmed)) {
      const parsed = Date.parse(`${trimmed}T00:00:00.000Z`);
      if (!Number.isNaN(parsed)) {
        const roundtrip = new Date(parsed).toISOString().slice(0, 10);
        if (roundtrip === trimmed) {
          return trimmed;
        }
      }
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString().slice(0, 10);
    }
  }
  return formatCalendarDateUtc(fallbackDate);
}

/**
 * Normalizes a timestamp input to canonical UTC ISO-8601 (`...Z`).
 */
export function normalizeUtcIso(
  raw: string | null | undefined,
  fallbackIso: string,
): string {
  if (!raw || !raw.trim()) {
    return fallbackIso;
  }
  const trimmed = raw.trim();
  const parsed = CALENDAR_DATE_REGEX.test(trimmed)
    ? Date.parse(`${trimmed}T00:00:00.000Z`)
    : Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return fallbackIso;
  }
  return new Date(parsed).toISOString();
}

/**
 * Normalizes a nullable timestamp input to canonical UTC ISO-8601 or null.
 */
export function normalizeNullableUtcIso(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = CALENDAR_DATE_REGEX.test(trimmed)
    ? Date.parse(`${trimmed}T00:00:00.000Z`)
    : Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return new Date(parsed).toISOString();
}
