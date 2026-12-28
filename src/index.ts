import packageJson from "../package.json";
import type { Env } from "./env";
import { buildMessage, deliver, loadVapid, runScheduled } from "./notify";
import {
  DEFAULT_PREFERENCES,
  deleteSubscription,
  getDayPrices,
  getThresholds,
  getSubscription,
  MAX_WINDOW_HOURS,
  putSubscription,
  validatePreferences,
  validateSubscription,
} from "./store";
import { thirds } from "./prices";
import { addDays, formatDayLabel, isIsoDate, isRestDay, madridNow } from "./time";
import {
  bestWindows,
  cheapRuns,
  daytimeWindows,
  firstUpcomingIndex,
  longestCheapRuns,
  type PriceWindow,
  priceLevel,
  priceLevels,
} from "./windows";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.json();
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function handlePrices(url: URL, env: Env): Promise<Response> {
  const today = madridNow(new Date()).date;
  const requested = url.searchParams.get("date") ?? "today";
  const date =
    requested === "today" ? today : requested === "tomorrow" ? addDays(today, 1) : requested;
  if (!isIsoDate(date)) return json({ error: "invalid_date" }, 400);

  const hours = Number(url.searchParams.get("hours") ?? DEFAULT_PREFERENCES.maxWindowHours);
  const maxHours = Number.isInteger(hours) ? Math.min(Math.max(hours, 1), MAX_WINDOW_HOURS) : 3;

  // upcoming=1 limits windows to those starting from the current hour on; they
  // may run into the next day when its prices are already out.
  const upcoming = url.searchParams.get("upcoming") === "1";
  const [prices, next] = await Promise.all([
    getDayPrices(env, date),
    upcoming ? getDayPrices(env, addDays(date, 1)).catch(() => null) : null,
  ]);
  if (!prices) return json({ error: "not_available", date }, 404);

  const thresholds = await getThresholds(env, date);
  const limits = thresholds ?? thirds(prices.slots.map((slot) => slot.price));
  const dayLevels = priceLevels(prices.slots, limits);
  const dayLength = prices.slots.length;

  const slots = [...prices.slots, ...(next?.slots ?? [])];
  const levels = next
    ? [...dayLevels, ...priceLevels(next.slots, await getThresholds(env, next.date))]
    : dayLevels;
  const fromIndex = upcoming ? firstUpcomingIndex(prices.slots, Date.now()) : 0;

  const windows = bestWindows(slots, maxHours, fromIndex, dayLength);
  const withLevel = (window: PriceWindow) => ({ ...window, level: priceLevel(window.average, limits) });
  const [run] = cheapRuns(slots.slice(fromIndex), levels.slice(fromIndex));

  return json({
    date,
    label: formatDayLabel(date),
    restDay: isRestDay(date),
    thresholds,
    slots: prices.slots,
    levels: dayLevels,
    // End of the cheap run in progress, which may be tomorrow.
    cheapUntil: levels[fromIndex] === "cheap" ? run.endLabel : null,
    windows: windows.map(withLevel),
    daytimeWindows: daytimeWindows(slots, windows, dayLength).map(withLevel),
    longestCheap: longestCheapRuns(slots, levels, windows.length, fromIndex, dayLength),
  });
}

async function handleSubscribe(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const subscription = validateSubscription(body?.subscription);
  const prefs = validatePreferences(body?.prefs);
  if (!subscription || !prefs) return json({ error: "invalid_body" }, 400);

  const existing = await getSubscription(env, subscription.endpoint);
  await putSubscription(env, {
    ...existing,
    subscription,
    prefs,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  });
  return json({ ok: true });
}

async function handleUnsubscribe(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (typeof body?.endpoint !== "string") return json({ error: "invalid_body" }, 400);
  await deleteSubscription(env, body.endpoint);
  return json({ ok: true });
}

/** Sends a sample notification right away so the user can check delivery. */
async function handleTest(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (typeof body?.endpoint !== "string") return json({ error: "invalid_body" }, 400);
  const record = await getSubscription(env, body.endpoint);
  if (!record) return json({ error: "not_subscribed" }, 404);
  const vapid = loadVapid(env);
  if (!vapid) return json({ error: "vapid_not_configured" }, 500);

  const now = new Date();
  const local = madridNow(now);
  const today = await getDayPrices(env, local.date);
  const tomorrow = await getDayPrices(env, addDays(local.date, 1));
  const message = (tomorrow && buildMessage("evening", tomorrow, await getThresholds(env, tomorrow.date), record.prefs, now.getTime())) ??
    (today && buildMessage("morning", today, await getThresholds(env, today.date), record.prefs, now.getTime())) ?? {
      title: "Precio de la luz",
      body: "Las notificaciones funcionan.",
      tag: "test",
      url: "/",
    };

  const result = await deliver(vapid, record.subscription, message, 600, "test");
  if (result === "gone") await deleteSubscription(env, record.subscription.endpoint);
  return json({ result }, result === "ok" ? 200 : 502);
}

async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  switch (route) {
    case "GET /api/config":
      return json({
        version: packageJson.version,
        vapidPublicKey: env.VAPID_PUBLIC_KEY,
        maxWindowHours: MAX_WINDOW_HOURS,
        defaults: DEFAULT_PREFERENCES,
      });
    case "GET /api/prices":
      return handlePrices(url, env);
    case "PUT /api/subscription":
      return handleSubscribe(request, env);
    case "DELETE /api/subscription":
      return handleUnsubscribe(request, env);
    case "POST /api/test":
      return handleTest(request, env);
    default:
      return json({ error: "not_found" }, 404);
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env);
      } catch (error) {
        console.error("API error", error);
        return json({ error: "internal_error" }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduled(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;
