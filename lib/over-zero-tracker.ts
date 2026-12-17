import { getLastDigit } from './digit-stats';

const DIGIT_COUNT = 10;
const BUFFER_SIZE = 100;
const CURRENT_WINDOW_SIZE = 15;
const RECENT_WINDOW_SIZE = 35;

const CURRENT_WINDOW_WEIGHT = 0.5;
const RECENT_WINDOW_WEIGHT = 0.35;
const FULL_WINDOW_WEIGHT = 0.15;

export interface OverZeroDigitRank {
  digit: number;
  weightedFrequency: number;
  frequency: number;
  lastSeenGap: number;
}

export interface OverZeroSnapshot {
  counts: number[];
  percentages: number[];
  current15Counts: number[];
  current15Percentages: number[];
  recent35Counts: number[];
  recent35Percentages: number[];
  weightedPercentages: number[];
  rankedDigits: OverZeroDigitRank[];
  topDigit: number;
  topPct: number;
  totalTicks: number;
}

export class OverZeroTracker {
  private readonly ring = new Uint8Array(BUFFER_SIZE);
  private readonly lastSeenAt = new Float64Array(DIGIT_COUNT).fill(-1);
  private nextIndex = 0;
  private totalTicks = 0;

  ingestPrice(price: number, pipSize: number): void {
    this.ingestDigit(getLastDigit(price, pipSize));
  }

  ingestHistory(prices: number[], pipSize: number): void {
    const start = Math.max(0, prices.length - BUFFER_SIZE);
    for (let index = start; index < prices.length; index++) {
      this.ingestPrice(prices[index], pipSize);
    }
  }

  ingestDigit(digit: number): void {
    if (!Number.isInteger(digit) || digit < 0 || digit >= DIGIT_COUNT) return;

    this.ring[this.nextIndex] = digit;
    this.lastSeenAt[digit] = this.totalTicks;
    this.nextIndex = (this.nextIndex + 1) % BUFFER_SIZE;
    this.totalTicks++;
  }

  snapshot(): OverZeroSnapshot {
    const total = Math.min(this.totalTicks, BUFFER_SIZE);
    const counts = new Array<number>(DIGIT_COUNT).fill(0);
    const recentCounts = new Array<number>(DIGIT_COUNT).fill(0);
    const currentCounts = new Array<number>(DIGIT_COUNT).fill(0);

    for (let age = 0; age < total; age++) {
      const index = (this.nextIndex - 1 - age + BUFFER_SIZE) % BUFFER_SIZE;
      const digit = this.ring[index];
      counts[digit]++;
      if (age < RECENT_WINDOW_SIZE) recentCounts[digit]++;
      if (age < CURRENT_WINDOW_SIZE) currentCounts[digit]++;
    }

    const currentTotal = Math.min(total, CURRENT_WINDOW_SIZE);
    const recentTotal = Math.min(total, RECENT_WINDOW_SIZE);
    const percentages = counts.map((count) => (total > 0 ? (count / total) * 100 : 0));
    const current15Percentages = currentCounts.map((count) =>
      currentTotal > 0 ? (count / currentTotal) * 100 : 0
    );
    const recent35Percentages = recentCounts.map((count) =>
      recentTotal > 0 ? (count / recentTotal) * 100 : 0
    );
    const weightedPercentages = counts.map((_, digit) => {
      const currentPct = current15Percentages[digit];
      const recentPct = recent35Percentages[digit];
      const fullPct = total > 0 ? (counts[digit] / total) * 100 : 0;
      return (
        currentPct * CURRENT_WINDOW_WEIGHT +
        recentPct * RECENT_WINDOW_WEIGHT +
        fullPct * FULL_WINDOW_WEIGHT
      );
    });

    const rankedDigits = Array.from({ length: DIGIT_COUNT }, (_, digit) => ({
      digit,
      weightedFrequency: weightedPercentages[digit],
      frequency: percentages[digit],
      lastSeenGap:
        this.lastSeenAt[digit] < 0
          ? Number.POSITIVE_INFINITY
          : this.totalTicks - 1 - this.lastSeenAt[digit],
    })).sort((left, right) => {
      const frequencyDifference = right.weightedFrequency - left.weightedFrequency;
      if (Math.abs(frequencyDifference) > 1e-10) return frequencyDifference;
      return left.lastSeenGap - right.lastSeenGap || left.digit - right.digit;
    });

    const topDigit = rankedDigits[0].digit;
    return {
      counts,
      percentages,
      current15Counts: currentCounts,
      current15Percentages,
      recent35Counts: recentCounts,
      recent35Percentages,
      weightedPercentages,
      rankedDigits,
      topDigit,
      topPct: weightedPercentages[topDigit],
      totalTicks: total,
    };
  }
}
