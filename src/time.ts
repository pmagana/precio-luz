export const TIME_ZONE = "Europe/Madrid";

const partsFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const hourFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const dayLabelFormatter = new Intl.DateTimeFormat("es-ES", {
  timeZone: "UTC",
  weekday: "long",
  day: "numeric",
  month: "short",
});

/** Wall-clock date and time in Madrid. */
export interface LocalNow {
  /** Local date as YYYY-MM-DD. */
  date: string;
  /** Minutes since local midnight. */
  minutes: number;
}

export function madridNow(now: Date): LocalNow {
  const parts: Record<string, string> = {};
  for (const part of partsFormatter.formatToParts(now)) {
    parts[part.type] = part.value;
  }
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

export function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** Formats an epoch timestamp as HH:MM in Madrid time. */
export function formatHour(timestamp: number): string {
  return hourFormatter.format(new Date(timestamp));
}

/** Formats a YYYY-MM-DD date as e.g. "martes, 1 dic". */
export function formatDayLabel(date: string): string {
  return dayLabelFormatter.format(new Date(`${date}T12:00:00Z`)).replace(".", "");
}

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

/** Parses "HH:MM" into minutes since midnight, or null if invalid. */
export function parseTime(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}
