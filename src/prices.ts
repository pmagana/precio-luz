import { addDays, formatHour, isRestDay } from "./time";

const REE_URL = "https://apidatos.ree.es/es/datos/mercados/precios-mercados-tiempo-real";
const HOUR_MS = 3_600_000;
/** Days before a date whose prices tell whether it is cheap or expensive. */
const RECENT_DAYS = 15;

/** One hourly PVPC price. */
export interface PriceSlot {
  /** Start of the hour as epoch milliseconds. */
  start: number;
  /** Local start time, HH:MM. */
  startLabel: string;
  /** Local end time, HH:MM. */
  endLabel: string;
  /** Price in €/kWh. */
  price: number;
}

export interface DayPrices {
  date: string;
  slots: PriceSlot[];
}

interface ReeValue {
  value: number;
  datetime: string;
}

interface ReeIncluded {
  type?: string;
  attributes?: { title?: string; values?: ReeValue[] };
}

function pvpcValues(body: unknown): ReeValue[] {
  const included = (body as { included?: ReeIncluded[] } | null)?.included;
  if (!Array.isArray(included)) return [];
  const pvpc = included.find((item) => item.type === "PVPC" || item.attributes?.title === "PVPC");
  const values = pvpc?.attributes?.values;
  if (!Array.isArray(values)) return [];
  return values.filter((item) => typeof item.value === "number" && typeof item.datetime === "string");
}

/** Extracts the PVPC series for `date` from a REE API response. */
export function parseReeResponse(date: string, body: unknown): DayPrices | null {
  const slots = pvpcValues(body)
    .filter((item) => item.datetime.slice(0, 10) === date)
    .map((item): PriceSlot => {
      const start = Date.parse(item.datetime);
      return {
        start,
        startLabel: formatHour(start),
        endLabel: formatHour(start + HOUR_MS),
        price: item.value / 1000,
      };
    })
    .filter((slot) => !Number.isNaN(slot.start))
    .sort((a, b) => a.start - b.start);

  // A day has 23-25 hours depending on DST changes.
  if (slots.length < 23) return null;
  return { date, slots };
}

/** Prices in €/kWh below `low` are cheap; from `high` up, expensive. */
export interface PriceThresholds {
  low: number;
  high: number;
}

/** Thresholds that split a list of prices into thirds. */
export function thirds(prices: number[]): PriceThresholds {
  const sorted = [...prices].sort((a, b) => a - b);
  return {
    low: sorted[Math.floor(sorted.length / 3)],
    high: sorted[Math.floor((sorted.length * 2) / 3)],
  };
}

/**
 * Thresholds from the days in a REE response of the same kind as `date`:
 * working days, or weekends and holidays.
 */
export function thresholdsForDayKind(date: string, body: unknown): PriceThresholds | null {
  const restDay = isRestDay(date);
  const prices = pvpcValues(body)
    .filter((item) => isRestDay(item.datetime.slice(0, 10)) === restDay)
    .map((item) => item.value / 1000);
  return prices.length > 0 ? thirds(prices) : null;
}

async function fetchRee(from: string, to: string): Promise<unknown> {
  const url = new URL(REE_URL);
  url.searchParams.set("start_date", `${from}T00:00`);
  url.searchParams.set("end_date", `${to}T23:59`);
  url.searchParams.set("time_trunc", "hour");

  const response = await fetch(url.toString(), { headers: { Accept: "application/json" } });
  if (!response.ok) {
    console.log(`REE prices from ${from} to ${to} unavailable: HTTP ${response.status}`);
    return null;
  }
  return response.json();
}

/** Downloads PVPC prices for a local date; null when not yet published. */
export async function fetchDayPrices(date: string): Promise<DayPrices | null> {
  return parseReeResponse(date, await fetchRee(date, date));
}

/** Thresholds from the days of the same kind in the 15 days before `date`. */
export async function fetchThresholds(date: string): Promise<PriceThresholds | null> {
  return thresholdsForDayKind(date, await fetchRee(addDays(date, -RECENT_DAYS), addDays(date, -1)));
}
