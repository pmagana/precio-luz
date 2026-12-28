import type { Env } from "./env";
import { type DayPrices, fetchDayPrices, fetchThresholds, type PriceThresholds } from "./prices";
import { parseTime } from "./time";
import type { PushSubscriptionData } from "./webpush";

export const MAX_WINDOW_HOURS = 8;
const PRICES_TTL_SECONDS = 8 * 24 * 3600;

export interface Preferences {
  /** Longest window to report; every length from 1 up to this is sent. */
  maxWindowHours: number;
  /** Local "HH:MM" for tomorrow's summary, or null if disabled. */
  eveningTime: string | null;
  /** Local "HH:MM" for today's summary, or null if disabled. */
  morningTime: string | null;
  /** Minutes before a cheap run starts to send an alert, or null if disabled. */
  cheapAlert: number | null;
  /** Whether to also report the longest cheap run of the day. */
  longestCheap: boolean;
}

/** Lead times offered for the cheap-run alert, in minutes. */
export const CHEAP_ALERT_LEADS = [0, 15, 30];

export const DEFAULT_PREFERENCES: Preferences = {
  maxWindowHours: 3,
  eveningTime: "21:00",
  morningTime: "07:30",
  cheapAlert: null,
  longestCheap: true,
};

export interface SubscriptionRecord {
  subscription: PushSubscriptionData;
  prefs: Preferences;
  /** Local date of the last evening notification. */
  lastEvening?: string;
  /** Local date of the last morning notification. */
  lastMorning?: string;
  /** Start (epoch ms) of the last cheap run alerted. */
  lastCheapAlert?: number;
  createdAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function validTimeOrNull(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && parseTime(value) !== null ? value : undefined;
}

export function validatePreferences(input: unknown): Preferences | null {
  if (!isRecord(input)) return null;
  const { maxWindowHours } = input;
  const eveningTime = validTimeOrNull(input.eveningTime);
  const morningTime = validTimeOrNull(input.morningTime);
  // Older clients do not send the fields added later.
  const cheapAlert = input.cheapAlert ?? null;
  const longestCheap = input.longestCheap ?? DEFAULT_PREFERENCES.longestCheap;
  if (cheapAlert !== null && !CHEAP_ALERT_LEADS.includes(cheapAlert as number)) return null;
  if (
    typeof maxWindowHours !== "number" ||
    !Number.isInteger(maxWindowHours) ||
    maxWindowHours < 1 ||
    maxWindowHours > MAX_WINDOW_HOURS ||
    eveningTime === undefined ||
    morningTime === undefined ||
    typeof longestCheap !== "boolean"
  ) {
    return null;
  }
  return { maxWindowHours, eveningTime, morningTime, cheapAlert: cheapAlert as number | null, longestCheap };
}

export function validateSubscription(input: unknown): PushSubscriptionData | null {
  if (!isRecord(input) || typeof input.endpoint !== "string" || !isRecord(input.keys)) return null;
  const { p256dh, auth } = input.keys;
  if (typeof p256dh !== "string" || typeof auth !== "string") return null;
  try {
    if (new URL(input.endpoint).protocol !== "https:") return null;
  } catch {
    return null;
  }
  return { endpoint: input.endpoint, keys: { p256dh, auth } };
}

async function subscriptionKey(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `sub:${hex}`;
}

export async function getSubscription(env: Env, endpoint: string) {
  return env.KV.get<SubscriptionRecord>(await subscriptionKey(endpoint), "json");
}

export async function putSubscription(env: Env, record: SubscriptionRecord): Promise<void> {
  await env.KV.put(await subscriptionKey(record.subscription.endpoint), JSON.stringify(record));
}

export async function deleteSubscription(env: Env, endpoint: string): Promise<void> {
  await env.KV.delete(await subscriptionKey(endpoint));
}

export async function listSubscriptionKeys(env: Env): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.KV.list({ prefix: "sub:", cursor });
    keys.push(...page.keys.map((key) => key.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

export async function getSubscriptionByKey(env: Env, key: string) {
  return env.KV.get<SubscriptionRecord>(key, "json");
}

/** Returns PVPC prices for a date, from KV when cached, otherwise from REE. */
export async function getDayPrices(env: Env, date: string): Promise<DayPrices | null> {
  const cacheKey = `prices:${date}`;
  const cached = await env.KV.get<DayPrices>(cacheKey, "json");
  if (cached) return cached;

  const prices = await fetchDayPrices(date);
  if (prices) {
    await env.KV.put(cacheKey, JSON.stringify(prices), { expirationTtl: PRICES_TTL_SECONDS });
  }
  return prices;
}

/** Thresholds to classify the prices of `date`; null if REE cannot provide them. */
export async function getThresholds(env: Env, date: string): Promise<PriceThresholds | null> {
  const cacheKey = `thresholds:${date}`;
  const cached = await env.KV.get<PriceThresholds>(cacheKey, "json");
  if (cached) return cached;

  try {
    const thresholds = await fetchThresholds(date);
    if (thresholds) {
      await env.KV.put(cacheKey, JSON.stringify(thresholds), { expirationTtl: PRICES_TTL_SECONDS });
    }
    return thresholds;
  } catch (error) {
    console.error(`Price thresholds for ${date} failed`, error);
    return null;
  }
}
