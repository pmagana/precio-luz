import { formatHour } from "./time";

const REE_URL = "https://apidatos.ree.es/es/datos/mercados/precios-mercados-tiempo-real";
const HOUR_MS = 3_600_000;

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

/** Extracts the PVPC series for `date` from a REE API response. */
export function parseReeResponse(date: string, body: unknown): DayPrices | null {
  const included = (body as { included?: ReeIncluded[] } | null)?.included;
  if (!Array.isArray(included)) return null;

  const pvpc = included.find((item) => item.type === "PVPC" || item.attributes?.title === "PVPC");
  const values = pvpc?.attributes?.values;
  if (!Array.isArray(values)) return null;

  const slots = values
    .filter((item) => typeof item.value === "number" && item.datetime?.slice(0, 10) === date)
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

/** Downloads PVPC prices for a local date; null when not yet published. */
export async function fetchDayPrices(
  date: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DayPrices | null> {
  const url = new URL(REE_URL);
  url.searchParams.set("start_date", `${date}T00:00`);
  url.searchParams.set("end_date", `${date}T23:59`);
  url.searchParams.set("time_trunc", "hour");

  const response = await fetchImpl(url.toString(), {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    console.log(`REE prices for ${date} unavailable: HTTP ${response.status}`);
    return null;
  }
  return parseReeResponse(date, await response.json());
}
