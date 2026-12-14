const CALENDAR_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const DEFAULT_TIMEZONE = "Asia/Shanghai";

export function isValidIanaTimezone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function resolveSafeTimezone(raw?: string): {
  timeZone: string;
  fallbackToUtc: boolean;
} {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return { timeZone: DEFAULT_TIMEZONE, fallbackToUtc: false };
  }
  if (isValidIanaTimezone(trimmed)) {
    return { timeZone: trimmed, fallbackToUtc: false };
  }
  return { timeZone: "UTC", fallbackToUtc: true };
}

export function getLocalDateAndHour(
  date: Date,
  timeZone: string = DEFAULT_TIMEZONE,
): { localDate: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const hourRaw = Number(get("hour") ?? "0");
  const hour = Number.isFinite(hourRaw) ? hourRaw % 24 : 0;
  return {
    localDate: year && month && day ? `${year}-${month}-${day}` : date.toISOString().slice(0, 10),
    hour,
  };
}

export function toDateKeyInTimezone(
  date: Date,
  timeZone: string = DEFAULT_TIMEZONE,
): string {
  return getLocalDateAndHour(date, timeZone).localDate;
}

export function computeExpiresAt(
  baseIso: string,
  shelfLifeDays: number | null | undefined,
): string | null {
  if (!shelfLifeDays || shelfLifeDays <= 0) {
    return null;
  }
  const baseMs = Date.parse(baseIso);
  if (Number.isNaN(baseMs)) {
    return null;
  }
  return new Date(baseMs + shelfLifeDays * MS_PER_DAY).toISOString();
}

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
  return normalizeNullableUtcIso(raw) ?? fallbackIso;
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
