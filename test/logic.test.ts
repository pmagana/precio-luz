import { describe, expect, it } from "vitest";
import fixture from "./fixtures/ree-2026-11-30.json";
import { buildMessage, cheapRunMessage, dueCheapRun, dueNotifications, followIntoNextDay } from "../src/notify";
import { type DayPrices, parseReeResponse, type PriceThresholds, thresholdsForDayKind } from "../src/prices";
import { DEFAULT_PREFERENCES, type SubscriptionRecord, validatePreferences } from "../src/store";
import { addDays, madridNow } from "../src/time";
import { bestWindows, cheapRuns, daytimeWindows, firstUpcomingIndex, longestCheapRuns, priceLevels } from "../src/windows";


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

  it("lets windows run into the next day but not start in it", () => {
    const { slots } = loadDay();
    const windows = bestWindows([...slots, ...slots], 3, 21, 24);
    expect(windows.map((w) => `${w.startLabel}-${w.endLabel}`)).toEqual(["23:00-00:00", "23:00-01:00", "23:00-02:00"]);
  });

  it("stops when the window no longer fits", () => {
    expect(bestWindows(loadDay().slots, 3, 22)).toHaveLength(2);
  });
});

describe("daytimeWindows", () => {
  const labels = (prices: number[], maxHours: number) => {
    const slots = loadDay().slots.map((slot, hour) => ({ ...slot, price: prices[hour] ?? 0.3 }));
    return daytimeWindows(slots, bestWindows(slots, maxHours)).map((w) => `${w.hours} ${w.startLabel}-${w.endLabel}`);
  };

  it("offers a daytime window only for lengths whose best one is overnight", () => {
    const prices = Array(24).fill(0.3);
    prices[3] = 0.1;
    prices[14] = 0.15;
    prices[15] = 0.15;
    // The best hour is 03:00, but the best two hours are already 14:00-16:00.
    expect(labels(prices, 2)).toEqual(["1 14:00-15:00"]);
  });

  it("offers nothing when the best windows are in the daytime", () => {
    const prices = Array(24).fill(0.3);
    prices[8] = 0.1;
    prices[9] = 0.1;
    expect(labels(prices, 2)).toEqual([]);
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
    const prefs = { maxWindowHours: 2, eveningTime: null, morningTime: "00:00", cheapAlert: null, longestCheap: true };
    expect(dueNotifications(record({ prefs }), { date: "2026-11-30", minutes: 0 })).toEqual(["morning"]);
    expect(dueNotifications(record({ prefs }), { date: "2026-11-30", minutes: 23 * 60 })).toEqual([]);
  });
});

describe("thresholdsForDayKind", () => {
  it("keeps working days apart from weekends and holidays", () => {
    const day = (date: string, prices: number[]) =>
      prices.map((value, hour) => ({ value, datetime: `${date}T0${hour}:00:00.000+01:00` }));
    const values = [
      ...day("2026-12-24", [300, 200, 400]), // Thursday
      ...day("2026-12-25", [100, 120, 110]), // Holiday
      ...day("2026-12-26", [150, 130, 140]), // Saturday
    ];
    const body = { included: [{ type: "PVPC", attributes: { values } }] };
    expect(thresholdsForDayKind("2026-12-28", body)).toEqual({ low: 0.3, high: 0.4 });
    expect(thresholdsForDayKind("2026-12-27", body)).toEqual({ low: 0.12, high: 0.14 });
    expect(thresholdsForDayKind("2026-12-28", null)).toBeNull();
  });
});

describe("priceLevels", () => {
  const count = (thresholds: PriceThresholds | null) => {
    const levels = priceLevels(loadDay().slots, thresholds);
    return ["cheap", "mid", "expensive"].map((level) => levels.filter((item) => item === level).length);
  };

  it("compares each hour with the recent thresholds", () => {
    expect(count({ low: 0.5, high: 0.6 })).toEqual([24, 0, 0]);
    expect(count({ low: 0.05, high: 0.1 })).toEqual([0, 0, 24]);
  });

  it("falls back to thirds of the day", () => {
    expect(count(null)).toEqual([8, 8, 8]);
  });
});

/** Cheap runs of the fixture day. */
const runs = (thresholds: PriceThresholds | null) =>
  cheapRuns(loadDay().slots, priceLevels(loadDay().slots, thresholds));

describe("cheapRuns", () => {
  it("groups consecutive hours in the cheapest third", () => {
    expect(runs(null).map((run) => `${run.startLabel}-${run.endLabel}`)).toEqual([
      "00:00-06:00",
      "14:00-16:00",
    ]);
  });
});

describe("longestCheapRuns", () => {
  /** Hours listed in `cheap` cost 0.1, the rest 0.3. */
  const longest = (cheap: number[], minHours: number, fromIndex = 0) => {
    const slots = loadDay().slots.map((slot, hour) => ({ ...slot, price: cheap.includes(hour) ? 0.1 : 0.3 }));
    const { overall, daytime } = longestCheapRuns(slots, priceLevels(slots, { low: 0.2, high: 0.25 }), minHours, fromIndex);
    return [overall, daytime].map((run) => run && `${run.hours} ${run.startLabel}-${run.endLabel}`);
  };
  const night = [0, 1, 2, 3, 4, 5];
  const midday = [12, 13, 14, 15];

  it("adds the longest daytime run when the longest one is overnight", () => {
    expect(longest([...night, ...midday], 3)).toEqual(["6 00:00-06:00", "4 12:00-16:00"]);
  });

  it("does not repeat a run that is already in the daytime", () => {
    expect(longest([1, 2, ...midday], 3)).toEqual(["4 12:00-16:00", null]);
    expect(longest([5, 6, 7, 8, 9, 10, 11, 12], 3)).toEqual(["8 05:00-13:00", null]);
  });

  it("leaves out runs the best windows already cover", () => {
    expect(longest([...night, ...midday], 4)).toEqual(["6 00:00-06:00", null]);
    expect(longest([...night, ...midday], 6)).toEqual([null, null]);
  });

  it("follows a run into the next day but does not start there", () => {
    const cheap = [22, 23, 24, 25, 26, 36, 37, 38, 39, 40, 41];
    const { slots } = loadDay();
    const next = slots.map((slot) => ({ ...slot, start: slot.start + 24 * 3_600_000 }));
    const levels = Array.from({ length: 48 }, (_, i) => (cheap.includes(i) ? "cheap" : "mid") as "cheap" | "mid");
    const { overall, daytime } = longestCheapRuns([...slots, ...next], levels, 3, 21, 24);
    expect(overall).toMatchObject({ hours: 5, startLabel: "22:00", endLabel: "03:00" });
    expect(daytime).toBeNull();
  });

  it("ignores hours before the start index", () => {
    expect(longest([...night, ...midday], 3, 7)).toEqual(["4 12:00-16:00", null]);
  });
});

describe("dueCheapRun", () => {
  const at = (iso: string) => [Date.parse(iso), madridNow(new Date(iso))] as const;
  const withLead = (cheapAlert: number | null, extra: Partial<SubscriptionRecord> = {}) =>
    record({ prefs: { ...DEFAULT_PREFERENCES, cheapAlert }, ...extra });

  it("alerts at the configured lead time, once per run", () => {
    expect(dueCheapRun(withLead(0), loadDay(), null, ...at("2026-11-30T13:00:00Z"))?.startLabel).toBe("14:00");
    expect(dueCheapRun(withLead(15), loadDay(), null, ...at("2026-11-30T12:45:00Z"))?.startLabel).toBe("14:00");
    expect(dueCheapRun(withLead(15), loadDay(), null, ...at("2026-11-30T12:30:00Z"))).toBeNull();
    const alerted = withLead(0, { lastCheapAlert: Date.parse("2026-11-30T13:00:00Z") });
    expect(dueCheapRun(alerted, loadDay(), null, ...at("2026-11-30T13:00:00Z"))).toBeNull();
  });

  it("alerts at 08:00 about runs that began overnight and are still going", () => {
    // Every hour is cheap, so the run lasts from 00:00 to 00:00.
    const allCheap = { low: 1, high: 2 };
    const eight = at("2026-11-30T07:00:00Z");
    const run = dueCheapRun(withLead(30), loadDay(), allCheap, ...eight);
    expect(run && cheapRunMessage(run, eight[0]).title).toBe("La luz está barata hasta las 00:00");
    expect(dueCheapRun(withLead(30), loadDay(), allCheap, ...at("2026-11-30T06:45:00Z"))).toBeNull();
    expect(dueCheapRun(withLead(30), loadDay(), allCheap, ...at("2026-11-30T09:00:00Z"))).toBeNull();
    // The fixture's own overnight run is over by 06:00.
    expect(dueCheapRun(withLead(0), loadDay(), null, ...eight)).toBeNull();
  });

  it("words the alert by the time left", () => {
    const [, run] = runs(null);
    expect(cheapRunMessage(run, run.start - 15 * 60_000).title).toBe("En 15 min empieza una franja barata");
    expect(cheapRunMessage(run, run.start).title).toBe("Empieza una franja barata");
  });

  it("follows a run that lasts until midnight into the next day", () => {
    const today = loadDay();
    const next = { ...today, slots: today.slots.map((slot) => ({ ...slot, start: slot.start + 24 * 3_600_000 })) };
    const [lateRun] = cheapRuns(today.slots.slice(22), ["cheap", "cheap"]);
    const followed = followIntoNextDay(lateRun, next, null);
    expect(followed).toMatchObject({ start: lateRun.start, hours: 8, startLabel: "22:00", endLabel: "06:00" });
    const prices = [...today.slots.slice(22), ...next.slots.slice(0, 6)].map((slot) => slot.price);
    expect(followed.average).toBeCloseTo(prices.reduce((sum, price) => sum + price, 0) / 8, 8);
    // The next day starts expensive.
    expect(followIntoNextDay(lateRun, next, { low: 0.01, high: 0.02 })).toEqual(lateRun);
  });

  it("stays quiet at night and when disabled", () => {
    expect(dueCheapRun(withLead(0), loadDay(), null, ...at("2026-11-29T23:00:00Z"))).toBeNull();
    expect(dueCheapRun(withLead(null), loadDay(), null, ...at("2026-11-30T13:00:00Z"))).toBeNull();
  });
});

describe("buildMessage", () => {
  const prefs = (maxWindowHours: number, longestCheap = false) => ({ ...DEFAULT_PREFERENCES, maxWindowHours, longestCheap });

  it("formats the evening message for the whole day", () => {
    const message = buildMessage("evening", loadDay(), null, prefs(2), 0);
    expect(message?.title).toBe("Mañana, lunes, 30 nov: mejores horas");
    expect(message?.body).toBe(
      [
        "1 h: 01:00–02:00 · 0,173 €/kWh (barato)",
        "2 h: 01:00–03:00 · 0,173 €/kWh (barato)",
        "De día:",
        "1 h: 14:00–15:00 · 0,196 €/kWh (barato)",
        "2 h: 14:00–16:00 · 0,204 €/kWh (barato)",
      ].join("\n"),
    );
  });

  it("skips past hours in the morning message", () => {
    const message = buildMessage("morning", loadDay(), null, prefs(1), Date.parse("2026-11-30T08:30:00Z"));
    expect(message?.body.split("\n")[0]).toBe("1 h: 14:00–15:00 · 0,196 €/kWh (barato)");
    expect(message?.body).not.toContain("De día");
  });

  it("adds the longest cheap runs unless disabled", () => {
    const longestLines = (preferences: typeof DEFAULT_PREFERENCES) =>
      buildMessage("evening", loadDay(), null, preferences, 0)
        ?.body.split("\n")
        .filter((line) => line.startsWith("Barato"))
        .map((line) => line.split(" · ")[0]);
    const both = ["Barato 6 h seguidas: 00:00–06:00", "Barato 2 h seguidas: 14:00–16:00"];
    expect(longestLines(prefs(1, true))).toEqual(both);
    expect(longestLines(prefs(1, false))).toEqual([]);
    const { longestCheap: _omitted, ...legacy } = prefs(1);
    expect(longestLines(legacy as typeof DEFAULT_PREFERENCES)).toEqual(both);
  });

  it("rates each window against the recent thresholds", () => {
    const firstLine = (thresholds: PriceThresholds) =>
      buildMessage("evening", loadDay(), thresholds, prefs(1), 0)?.body.split("\n")[0];
    expect(firstLine({ low: 0.1, high: 0.2 })).toBe("1 h: 01:00–02:00 · 0,173 €/kWh (normal)");
    expect(firstLine({ low: 0.05, high: 0.1 })).toBe("1 h: 01:00–02:00 · 0,173 €/kWh (caro)");
  });
});

describe("validatePreferences", () => {
  it("accepts valid preferences and rejects invalid ones", () => {
    expect(validatePreferences(DEFAULT_PREFERENCES)).toEqual(DEFAULT_PREFERENCES);
    expect(validatePreferences({ ...DEFAULT_PREFERENCES, maxWindowHours: 0 })).toBeNull();
    expect(validatePreferences({ ...DEFAULT_PREFERENCES, eveningTime: "25:00" })).toBeNull();
    expect(validatePreferences({ ...DEFAULT_PREFERENCES, morningTime: null })).not.toBeNull();
    expect(validatePreferences({ ...DEFAULT_PREFERENCES, cheapAlert: 15 })?.cheapAlert).toBe(15);
    expect(validatePreferences({ ...DEFAULT_PREFERENCES, cheapAlert: 20 })).toBeNull();
    const { cheapAlert: _omitted, ...legacy } = DEFAULT_PREFERENCES;
    expect(validatePreferences(legacy)?.cheapAlert).toBeNull();
    const { longestCheap: _missing, ...older } = DEFAULT_PREFERENCES;
    expect(validatePreferences(older)?.longestCheap).toBe(true);
    expect(validatePreferences({ ...DEFAULT_PREFERENCES, longestCheap: false })?.longestCheap).toBe(false);
    expect(validatePreferences({ ...DEFAULT_PREFERENCES, longestCheap: "yes" })).toBeNull();
  });
});
