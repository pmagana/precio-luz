import type { Env } from "./env";
import { type DayPrices, type PriceThresholds, thirds } from "./prices";
import {
  deleteSubscription,
  getDayPrices,
  getThresholds,
  getSubscriptionByKey,
  listSubscriptionKeys,
  type Preferences,
  putSubscription,
  type SubscriptionRecord,
} from "./store";
import { addDays, formatDayLabel, type LocalNow, madridNow, parseTime } from "./time";
import { type PushSubscriptionData, sendPush, type VapidKeys } from "./webpush";
import {
  bestWindows,
  type CheapRun,
  cheapRuns,
  daytimeWindows,
  firstUpcomingIndex,
  longestCheapRuns,
  type PriceWindow,
  priceLevel,
  priceLevels,
} from "./windows";

export type NotificationKind = "evening" | "morning";

/** How long after the configured morning time a missed run may still send. */
const MORNING_GRACE_MINUTES = 180;

/** Cheap-run alerts are only sent between these local times (minutes). */
const CHEAP_ALERT_FROM = 8 * 60;
const CHEAP_ALERT_UNTIL = 23 * 60;
/** A cheap-run alert may still go out one cron tick after the run starts. */
const CHEAP_ALERT_GRACE_MS = 15 * 60_000;

/** Notifications cannot show colours, so levels are written out. */
const LEVEL_WORDS = { cheap: "barato", mid: "normal", expensive: "caro" };

export interface PushMessage {
  title: string;
  body: string;
  tag: string;
  url: string;
}

export type DeliveryResult = "ok" | "gone" | "failed";

export function formatPrice(price: number): string {
  const value = price.toLocaleString("es-ES", {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  });
  return `${value} €/kWh`;
}

/** Notifications whose local time has arrived and that were not sent today. */
export function dueNotifications(record: SubscriptionRecord, now: LocalNow): NotificationKind[] {
  const due: NotificationKind[] = [];
  const evening = record.prefs.eveningTime ? parseTime(record.prefs.eveningTime) : null;
  if (evening !== null && now.minutes >= evening && record.lastEvening !== now.date) {
    due.push("evening");
  }
  const morning = record.prefs.morningTime ? parseTime(record.prefs.morningTime) : null;
  if (
    morning !== null &&
    now.minutes >= morning &&
    now.minutes < morning + MORNING_GRACE_MINUTES &&
    record.lastMorning !== now.date
  ) {
    due.push("morning");
  }
  return due;
}

/**
 * Builds the notification text. Evening messages cover the whole next day;
 * morning messages only cover hours that have not started yet. Overnight
 * windows are followed by their daytime alternatives.
 */
export function buildMessage(
  kind: NotificationKind,
  prices: DayPrices,
  thresholds: PriceThresholds | null,
  prefs: Preferences,
  now: number,
): PushMessage | null {
  const fromIndex = kind === "morning" ? firstUpcomingIndex(prices.slots, now) : 0;
  const windows = bestWindows(prices.slots, prefs.maxWindowHours, fromIndex);
  if (windows.length === 0) return null;

  const limits = thresholds ?? thirds(prices.slots.map((slot) => slot.price));
  const line = (window: PriceWindow) =>
    `${window.hours} h: ${window.startLabel}–${window.endLabel} · ${formatPrice(window.average)} (${LEVEL_WORDS[priceLevel(window.average, limits)]})`;
  const runLine = (run: CheapRun) =>
    `Barato ${run.hours} h seguidas: ${run.startLabel}–${run.endLabel} · ${formatPrice(run.average)}`;
  const lines = windows.map(line);
  const daytimeLines = daytimeWindows(prices.slots, windows).map(line);
  // Records saved before this option existed lack the field.
  if (prefs.longestCheap ?? true) {
    const levels = priceLevels(prices.slots, limits);
    const longest = longestCheapRuns(prices.slots, levels, windows.length, fromIndex);
    if (longest.overall) lines.push(runLine(longest.overall));
    if (longest.daytime) daytimeLines.push(runLine(longest.daytime));
  }
  if (daytimeLines.length > 0) lines.push("De día:", ...daytimeLines);

  const day = kind === "evening" ? "Mañana" : "Hoy";
  return {
    title: `${day}, ${formatDayLabel(prices.date)}: mejores horas`,
    body: lines.join("\n"),
    tag: `prices-${prices.date}`,
    url: `/?date=${prices.date}`,
  };
}

/**
 * The cheap run to alert about now, if any: once per run and outside quiet
 * hours. Runs that began overnight and are still going are alerted at 08:00.
 */
export function dueCheapRun(
  record: SubscriptionRecord,
  prices: DayPrices,
  thresholds: PriceThresholds | null,
  now: number,
  local: LocalNow,
): CheapRun | null {
  const lead = record.prefs.cheapAlert ?? null;
  if (lead === null) return null;
  if (local.minutes < CHEAP_ALERT_FROM || local.minutes >= CHEAP_ALERT_UNTIL) return null;
  const quietEnd = now - (local.minutes - CHEAP_ALERT_FROM) * 60_000;
  return (
    cheapRuns(prices.slots, priceLevels(prices.slots, thresholds)).find(
      (run) =>
        now >= run.start - lead * 60_000 &&
        now <= Math.max(run.start, quietEnd) + CHEAP_ALERT_GRACE_MS &&
        now < run.end &&
        record.lastCheapAlert !== run.start,
    ) ?? null
  );
}

/** Extends a run that lasts until midnight with the next day's first cheap hours. */
export function followIntoNextDay(
  run: CheapRun,
  next: DayPrices,
  thresholds: PriceThresholds | null,
): CheapRun {
  const [first] = cheapRuns(next.slots, priceLevels(next.slots, thresholds));
  if (first?.start !== run.end) return run;
  const hours = run.hours + first.hours;
  const average = (run.average * run.hours + first.average * first.hours) / hours;
  return { ...run, hours, end: first.end, endLabel: first.endLabel, average };
}

export function cheapRunMessage(run: CheapRun, now: number): PushMessage {
  const minutes = Math.round((run.start - now) / 60_000);
  let title = "Empieza una franja barata";
  if (minutes > 0) title = `En ${minutes} min empieza una franja barata`;
  else if (now > run.start + CHEAP_ALERT_GRACE_MS) title = `La luz está barata hasta las ${run.endLabel}`;
  return {
    title,
    body: `${run.startLabel}–${run.endLabel} · ${formatPrice(run.average)} de media`,
    tag: `cheap-${run.start}`,
    url: "/",
  };
}

export function loadVapid(env: Env): VapidKeys | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) return null;
  return {
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKeyJwk: JSON.parse(env.VAPID_PRIVATE_KEY) as JsonWebKey,
    subject: env.VAPID_SUBJECT,
  };
}

export async function deliver(
  vapid: VapidKeys,
  subscription: PushSubscriptionData,
  message: PushMessage,
  ttl: number,
  topic: string,
): Promise<DeliveryResult> {
  try {
    const response = await sendPush(subscription, JSON.stringify(message), vapid, { ttl, topic });
    if (response.ok) return "ok";
    if (response.status === 404 || response.status === 410) return "gone";
    console.error(`Push rejected with HTTP ${response.status}: ${await response.text()}`);
  } catch (error) {
    console.error("Push request failed", error);
  }
  return "failed";
}

/** Cron entry point: sends every notification that is due. */
export async function runScheduled(env: Env, now: Date): Promise<void> {
  const vapid = loadVapid(env);
  if (!vapid) {
    console.error("VAPID keys are not configured; skipping notifications");
    return;
  }

  const local = madridNow(now);
  const pricesByDate = new Map<string, Promise<DayPrices | null>>();
  const pricesFor = (date: string) => {
    if (!pricesByDate.has(date)) pricesByDate.set(date, getDayPrices(env, date));
    return pricesByDate.get(date)!;
  };

  const thresholdsByDate = new Map<string, Promise<PriceThresholds | null>>();
  const thresholdsFor = (date: string) => {
    if (!thresholdsByDate.has(date)) thresholdsByDate.set(date, getThresholds(env, date));
    return thresholdsByDate.get(date)!;
  };

  for (const key of await listSubscriptionKeys(env)) {
    const record = await getSubscriptionByKey(env, key);
    if (!record) continue;

    const sent: NotificationKind[] = [];
    let gone = false;
    for (const kind of dueNotifications(record, local)) {
      const date = kind === "evening" ? addDays(local.date, 1) : local.date;
      // Tomorrow's prices appear around 20:15; until then, retry on later runs.
      const prices = await pricesFor(date);
      if (!prices) continue;

      const message = buildMessage(
        kind,
        prices,
        await thresholdsFor(date),
        record.prefs,
        now.getTime(),
      );
      if (message) {
        const ttl = kind === "evening" ? 12 * 3600 : 4 * 3600;
        const result = await deliver(vapid, record.subscription, message, ttl, kind);
        if (result === "gone") {
          gone = true;
          break;
        }
        if (result === "failed") continue;
      }
      sent.push(kind);
    }

    let cheapAlerted: number | undefined;
    const wantsCheapAlert = !gone && record.prefs.cheapAlert != null;
    const today = wantsCheapAlert ? await pricesFor(local.date) : null;
    let run =
      today && dueCheapRun(record, today, await thresholdsFor(local.date), now.getTime(), local);
    if (run?.endLabel === "00:00") {
      const tomorrow = addDays(local.date, 1);
      const next = await pricesFor(tomorrow).catch(() => null);
      if (next) run = followIntoNextDay(run, next, await thresholdsFor(tomorrow));
    }
    if (run) {
      const ttl = 3600 + Math.max(0, Math.round((run.start - now.getTime()) / 1000));
      const result = await deliver(vapid, record.subscription, cheapRunMessage(run, now.getTime()), ttl, "cheap");
      if (result === "gone") gone = true;
      if (result === "ok") cheapAlerted = run.start;
    }

    if (gone) {
      await deleteSubscription(env, record.subscription.endpoint);
      continue;
    }
    if (sent.length > 0 || cheapAlerted !== undefined) {
      // Re-read so preference changes made during this run are not lost.
      const latest = (await getSubscriptionByKey(env, key)) ?? record;
      if (sent.includes("evening")) latest.lastEvening = local.date;
      if (sent.includes("morning")) latest.lastMorning = local.date;
      if (cheapAlerted !== undefined) latest.lastCheapAlert = cheapAlerted;
      await putSubscription(env, latest);
    }
  }
}
