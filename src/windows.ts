import { type PriceSlot, type PriceThresholds, thirds } from "./prices";

/** Cheapest run of consecutive hours of a given length. */
export interface PriceWindow {
  hours: number;
  startIndex: number;
  startLabel: string;
  endLabel: string;
  /** Average price in €/kWh. */
  average: number;
}

/**
 * Finds the cheapest window for every length from 1 to `maxHours`.
 *
 * Windows start between `fromIndex` and `startLimit` (exclusive), so past hours
 * can be skipped and today's windows can still run into tomorrow.
 */
export function bestWindows(
  slots: PriceSlot[],
  maxHours: number,
  fromIndex = 0,
  startLimit = slots.length,
): PriceWindow[] {
  const windows: PriceWindow[] = [];
  for (let hours = 1; hours <= maxHours; hours++) {
    let best: PriceWindow | null = null;
    for (let start = fromIndex; start < startLimit && start + hours <= slots.length; start++) {
      let sum = 0;
      for (let i = start; i < start + hours; i++) sum += slots[i].price;
      const average = sum / hours;
      // Strict comparison keeps the earliest window on ties.
      if (!best || average < best.average - 1e-9) {
        best = {
          hours,
          startIndex: start,
          startLabel: slots[start].startLabel,
          endLabel: slots[start + hours - 1].endLabel,
          average,
        };
      }
    }
    if (!best) break;
    windows.push(best);
  }
  return windows;
}

/** Windows starting before this local time get a daytime alternative. */
const DAY_START = "08:00";

function dayStartIndex(slots: PriceSlot[]): number {
  return slots.findIndex((slot) => slot.startLabel >= DAY_START);
}

/** Cheapest daytime window for each length whose best window starts overnight. */
export function daytimeWindows(
  slots: PriceSlot[],
  windows: PriceWindow[],
  startLimit = slots.length,
): PriceWindow[] {
  const dayIndex = dayStartIndex(slots);
  return bestWindows(slots, windows.length, dayIndex, startLimit).filter(
    (_, index) => windows[index].startIndex < dayIndex,
  );
}

/** Index of the first slot that has not started before the current hour. */
export function firstUpcomingIndex(slots: PriceSlot[], now: number): number {
  const currentHourStart = Math.floor(now / 3_600_000) * 3_600_000;
  const index = slots.findIndex((slot) => slot.start >= currentHourStart);
  return index === -1 ? slots.length : index;
}

export type PriceLevel = "cheap" | "mid" | "expensive";

export function priceLevel(price: number, { low, high }: PriceThresholds): PriceLevel {
  return price < low ? "cheap" : price < high ? "mid" : "expensive";
}

/** Classifies each hour; without thresholds, by thirds of the day itself. */
export function priceLevels(slots: PriceSlot[], thresholds: PriceThresholds | null): PriceLevel[] {
  const limits = thresholds ?? thirds(slots.map((slot) => slot.price));
  return slots.map((slot) => priceLevel(slot.price, limits));
}

/** Consecutive cheap hours. */
export interface CheapRun {
  hours: number;
  /** Start of the first hour, epoch milliseconds. */
  start: number;
  /** End of the last hour, epoch milliseconds. */
  end: number;
  startLabel: string;
  endLabel: string;
  /** Average price in €/kWh. */
  average: number;
}

/** Groups the cheap hours into runs. */
export function cheapRuns(slots: PriceSlot[], levels: PriceLevel[]): CheapRun[] {
  const runs: CheapRun[] = [];
  let first = -1;
  levels.forEach((level, index) => {
    const cheap = level === "cheap";
    if (cheap && first === -1) first = index;
    const runEnds = first !== -1 && (!cheap || index === slots.length - 1);
    if (!runEnds) return;
    const last = cheap ? index : index - 1;
    const run = slots.slice(first, last + 1);
    runs.push({
      hours: run.length,
      start: run[0].start,
      end: run[run.length - 1].start + 3_600_000,
      startLabel: run[0].startLabel,
      endLabel: run[run.length - 1].endLabel,
      average: run.reduce((sum, item) => sum + item.price, 0) / run.length,
    });
    first = -1;
  });
  return runs;
}

/**
 * Longest cheap run that starts from `fromIndex` until `startLimit` (exclusive),
 * and the longest one from the daytime on.
 *
 * Runs no longer than `minHours` are left out, since the best windows already
 * cover them, and so is a daytime run that is part of the overall one.
 */
export function longestCheapRuns(
  slots: PriceSlot[],
  levels: PriceLevel[],
  minHours: number,
  fromIndex = 0,
  startLimit = slots.length,
): { overall: CheapRun | null; daytime: CheapRun | null } {
  const longestFrom = (index: number) =>
    cheapRuns(slots.slice(index), levels.slice(index))
      .filter((run) => run.start <= slots[startLimit - 1].start)
      .reduce<CheapRun | null>(
        (longest, run) => (run.hours > (longest?.hours ?? minHours) ? run : longest),
        null,
      );
  const overall = longestFrom(fromIndex);
  const daytime = longestFrom(Math.max(fromIndex, dayStartIndex(slots)));
  return { overall, daytime: daytime?.end === overall?.end ? null : daytime };
}
