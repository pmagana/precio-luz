import { describe, expect, it } from "vitest";
import fixture from "./fixtures/ree-2026-11-30.json";
import { buildMessage, dueNotifications } from "../src/notify";
import { type DayPrices, parseReeResponse } from "../src/prices";
import { DEFAULT_PREFERENCES, type SubscriptionRecord, validatePreferences } from "../src/store";
import { addDays, madridNow } from "../src/time";
import { bestWindows, firstUpcomingIndex, summarize } from "../src/windows";


function loadDay(): DayPrices {
  const day = parseReeResponse("2026-11-30", fixture);
  if (!day) throw new Error("Fixture did not parse");
  return day;
}

function record(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  return {
    subscription: { endpoint: "https://push.example/abc", keys: { p256dh: "x", auth: "y" } },
    prefs: { ...DEFAULT_PREFERENCES },
    createdAt: "2026-11-30T00:00:00.000Z",
    ...overrides,
  };
}

describe("parseReeResponse", () => {
  it("extracts 24 hourly PVPC prices in €/kWh", () => {
    const day = loadDay();
    expect(day.slots).toHaveLength(24);
    expect(day.slots[0]).toMatchObject({ startLabel: "00:00", endLabel: "01:00" });
    expect(day.slots[0].price).toBeCloseTo(0.17955, 8);
    expect(day.slots[23]).toMatchObject({ startLabel: "23:00", endLabel: "00:00" });
  });

  it("rejects responses for another date or without PVPC", () => {
    expect(parseReeResponse("2026-12-01", fixture)).toBeNull();
    expect(parseReeResponse("2026-11-30", { included: [] })).toBeNull();
    expect(parseReeResponse("2026-11-30", null)).toBeNull();
  });
});

describe("bestWindows", () => {
  it("finds the cheapest window for each length", () => {
    const windows = bestWindows(loadDay().slots, 3);
    expect(windows.map((w) => `${w.hours} ${w.startLabel}-${w.endLabel}`)).toEqual([
      "1 01:00-02:00",
      "2 01:00-03:00",
      "3 01:00-04:00",
    ]);
    expect(windows[2].average).toBeCloseTo(0.17339, 5);
  });

  it("ignores hours before the start index", () => {
    const [first] = bestWindows(loadDay().slots, 1, 9);
    expect(first.startLabel).toBe("14:00");
  });

  it("stops when the window no longer fits", () => {
    expect(bestWindows(loadDay().slots, 3, 22)).toHaveLength(2);
  });
});

describe("summarize", () => {
  it("returns average, minimum and maximum", () => {
    const summary = summarize(loadDay().slots);
    expect(summary.max.startLabel).toBe("19:00");
    expect(summary.min.startLabel).toBe("01:00");
  });
});

describe("time helpers", () => {
  it("converts UTC to Madrid wall-clock time", () => {
    expect(madridNow(new Date("2026-11-30T20:15:00Z"))).toEqual({ date: "2026-11-30", minutes: 21 * 60 + 15 });
    expect(madridNow(new Date("2026-07-01T22:30:00Z"))).toEqual({ date: "2026-07-02", minutes: 30 });
  });

  it("adds days across month boundaries", () => {
    expect(addDays("2026-11-30", 1)).toBe("2026-12-01");
  });

  it("locates the first upcoming hour", () => {
    const slots = loadDay().slots;
    expect(firstUpcomingIndex(slots, Date.parse("2026-11-30T08:30:00Z"))).toBe(9);
  });
});

describe("dueNotifications", () => {
  it("sends the evening summary once per day after the configured time", () => {
    expect(dueNotifications(record(), { date: "2026-11-30", minutes: 20 * 60 + 59 })).toEqual([]);
    expect(dueNotifications(record(), { date: "2026-11-30", minutes: 21 * 60 })).toEqual(["evening"]);
    expect(
      dueNotifications(record({ lastEvening: "2026-11-30" }), { date: "2026-11-30", minutes: 22 * 60 }),
    ).toEqual([]);
  });

  it("sends the morning summary only within the grace period", () => {
    expect(dueNotifications(record(), { date: "2026-11-30", minutes: 7 * 60 + 30 })).toEqual(["morning"]);
    expect(dueNotifications(record(), { date: "2026-11-30", minutes: 11 * 60 })).toEqual([]);
  });

  it("supports midnight and disabled notifications", () => {
    const prefs = { maxWindowHours: 2, eveningTime: null, morningTime: "00:00" };
    expect(dueNotifications(record({ prefs }), { date: "2026-11-30", minutes: 0 })).toEqual(["morning"]);
    expect(dueNotifications(record({ prefs }), { date: "2026-11-30", minutes: 23 * 60 })).toEqual([]);
  });
});

describe("buildMessage", () => {
  it("formats the evening message for the whole day", () => {
    const message = buildMessage("evening", loadDay(), 2, 0);
    expect(message?.title).toBe("Mañana, lunes, 30 nov: mejores horas");
    expect(message?.body).toBe(
      [
        "1 h: 01:00–02:00 · 0,173 €/kWh",
        "2 h: 01:00–03:00 · 0,173 €/kWh",
        "Media 0,254 €/kWh · máx. 0,385 €/kWh a las 19:00",
      ].join("\n"),
    );
  });

  it("skips past hours in the morning message", () => {
    const message = buildMessage("morning", loadDay(), 1, Date.parse("2026-11-30T08:30:00Z"));
    expect(message?.body.split("\n")[0]).toBe("1 h: 14:00–15:00 · 0,196 €/kWh");
  });
});

describe("validatePreferences", () => {
  it("accepts valid preferences and rejects invalid ones", () => {
    expect(validatePreferences(DEFAULT_PREFERENCES)).toEqual(DEFAULT_PREFERENCES);
    expect(validatePreferences({ ...DEFAULT_PREFERENCES, maxWindowHours: 0 })).toBeNull();
    expect(validatePreferences({ ...DEFAULT_PREFERENCES, eveningTime: "25:00" })).toBeNull();
    expect(validatePreferences({ ...DEFAULT_PREFERENCES, morningTime: null })).not.toBeNull();
  });
});
