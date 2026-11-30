import type { PriceSlot } from "./prices";

/** Cheapest run of consecutive hours of a given length. */
export interface PriceWindow {
  hours: number;
  startIndex: number;
  startLabel: string;
  endLabel: string;
  /** Average price in €/kWh. */
  average: number;
}

export interface PriceSummary {
  average: number;
  min: PriceSlot;
  max: PriceSlot;
}

/**
 * Finds the cheapest window for every length from 1 to `maxHours`.
 *
 * Only slots at or after `fromIndex` are considered, so the morning
 * notification can skip hours that have already passed.
 */
export function bestWindows(slots: PriceSlot[], maxHours: number, fromIndex = 0): PriceWindow[] {
  const windows: PriceWindow[] = [];
  for (let hours = 1; hours <= maxHours; hours++) {
    let best: PriceWindow | null = null;
    for (let start = fromIndex; start + hours <= slots.length; start++) {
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

export function summarize(slots: PriceSlot[]): PriceSummary {
  let min = slots[0];
  let max = slots[0];
  let sum = 0;
  for (const slot of slots) {
    sum += slot.price;
    if (slot.price < min.price) min = slot;
    if (slot.price > max.price) max = slot;
  }
  return { average: sum / slots.length, min, max };
}

/** Index of the first slot that has not started before the current hour. */
export function firstUpcomingIndex(slots: PriceSlot[], now: number): number {
  const currentHourStart = Math.floor(now / 3_600_000) * 3_600_000;
  const index = slots.findIndex((slot) => slot.start >= currentHourStart);
  return index === -1 ? slots.length : index;
}
