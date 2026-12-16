const DIGIT_COUNT = 10;
const HISTORY_SIZE = 150;
const MAX_GAP = 30;
const EXPERT_COUNT = 5;
const LEARNING_RATE = 0.08;
const PERSIST_EVERY = 25;

export interface DigitMastery {
  digit: number;
  mastery: number;
  frequency: number;
  gap: number;
}

export interface HotDigitSnapshot {
  rankedDigits: DigitMastery[];
  hotDigits: number[];
  topFiveShare: number;
  chiSquare: number;
  klDivergence: number;
  totalTicks: number;
}

const normalize = (values: Float64Array, output: Float64Array) => {
  let total = 0;
  for (let i = 0; i < DIGIT_COUNT; i++) total += values[i];
  if (total <= 0) {
    output.fill(1 / DIGIT_COUNT);
    return;
  }
  for (let i = 0; i < DIGIT_COUNT; i++) output[i] = values[i] / total;
};

function digitFromPrice(price: number, pipSize: number): number {
  const formatted = price.toFixed(pipSize);
  return formatted.charCodeAt(formatted.length - 1) - 48;
}

/**
 * Incremental fixed-size digit statistics. Every live update touches only
 * fixed-size typed arrays; the historical backfill is bounded to 150 ticks.
 */
export class HotDigitTracker {
  private readonly ultra = new Float64Array(DIGIT_COUNT);
  private readonly fast = new Float64Array(DIGIT_COUNT);
  private readonly base = new Float64Array(DIGIT_COUNT);
  private readonly rollingCounts = new Uint16Array(DIGIT_COUNT);
  private readonly ring = new Uint8Array(HISTORY_SIZE);
  private readonly gaps = new Uint8Array(DIGIT_COUNT);
  private readonly hazardTrials = new Float64Array(MAX_GAP + 1);
  private readonly hazardHits = new Float64Array(MAX_GAP + 1);
  private readonly unigram = new Float64Array(DIGIT_COUNT * DIGIT_COUNT);
  private readonly bigram = new Float64Array(DIGIT_COUNT * DIGIT_COUNT * DIGIT_COUNT);
  private readonly trigram = new Float64Array(
    DIGIT_COUNT * DIGIT_COUNT * DIGIT_COUNT * DIGIT_COUNT
  );
  private readonly parity = new Float64Array(2);
  private readonly halfBoard = new Float64Array(2);
  private readonly expertWeights = new Float64Array(EXPERT_COUNT);
  private readonly expertPredictions = new Float64Array(EXPERT_COUNT * DIGIT_COUNT);
  private readonly expertScratch = new Float64Array(DIGIT_COUNT);
  private readonly expertOutput = new Float64Array(DIGIT_COUNT);
  private readonly storageKey: string;
  private previous = -1;
  private previousPrevious = -1;
  private previousPreviousPrevious = -1;
  private ringSize = 0;
  private ringHead = 0;
  private ticks = 0;

  constructor(symbol: string) {
    this.storageKey = `hd_mastery_${symbol}`;
    this.expertWeights.fill(1 / EXPERT_COUNT);
    this.loadWeights();
    this.refreshExpertPredictions();
  }

  ingestHistory(digits: readonly number[]): void {
    this.resetEvidence();
    const start = Math.max(0, digits.length - HISTORY_SIZE);
    for (let i = start; i < digits.length; i++) {
      const digit = digits[i];
      if (digit >= 0 && digit < DIGIT_COUNT) this.ingestDigit(digit, false);
    }
    this.refreshExpertPredictions();
  }

  ingestPrice(price: number, pipSize: number): void {
    const digit = digitFromPrice(price, pipSize);
    if (digit >= 0 && digit < DIGIT_COUNT) this.ingestDigit(digit, true);
  }

  ingestDigit(digit: number, persist = true): void {
    if (!Number.isInteger(digit) || digit < 0 || digit >= DIGIT_COUNT) return;

    if (this.ticks > 0) this.updateExpertWeights(digit);

    if (this.ringSize === HISTORY_SIZE) {
      this.rollingCounts[this.ring[this.ringHead]]--;
    } else {
      this.ringSize++;
    }
    this.ring[this.ringHead] = digit;
    this.ringHead = (this.ringHead + 1) % HISTORY_SIZE;
    this.rollingCounts[digit]++;

    for (let i = 0; i < DIGIT_COUNT; i++) {
      const isHit = i === digit;
      this.ultra[i] = this.ultra[i] * 0.94 + (isHit ? 1 : 0);
      this.fast[i] = this.fast[i] * 0.975 + (isHit ? 1 : 0);
      this.base[i] = this.base[i] * 0.99 + (isHit ? 1 : 0);
      const gap = Math.min(this.gaps[i], MAX_GAP);
      this.hazardTrials[gap]++;
      if (isHit) {
        this.hazardHits[gap]++;
        this.gaps[i] = 0;
      } else if (this.gaps[i] < MAX_GAP) {
        this.gaps[i]++;
      }
    }

    this.parity[digit & 1] = this.parity[digit & 1] * 0.99 + 1;
    this.halfBoard[digit < 5 ? 0 : 1] = this.halfBoard[digit < 5 ? 0 : 1] * 0.99 + 1;

    if (this.previous >= 0) {
      this.unigram[this.previous * DIGIT_COUNT + digit]++;
    }
    if (this.previousPrevious >= 0) {
      const context = this.previousPrevious * DIGIT_COUNT + this.previous;
      this.bigram[context * DIGIT_COUNT + digit]++;
    }
    if (this.previousPreviousPrevious >= 0) {
      const context =
        ((this.previousPreviousPrevious * DIGIT_COUNT + this.previousPrevious) *
          DIGIT_COUNT +
          this.previous) *
        DIGIT_COUNT;
      this.trigram[context + digit]++;
    }

    this.previousPreviousPrevious = this.previousPrevious;
    this.previousPrevious = this.previous;
    this.previous = digit;
    this.ticks++;
    this.refreshExpertPredictions();
    if (persist && this.ticks % PERSIST_EVERY === 0) this.persistWeights();
  }

  snapshot(): HotDigitSnapshot {
    const rankedDigits: DigitMastery[] = [];
    let topFiveCount = 0;
    let chiSquare = 0;
    let klDivergence = 0;
    const total = this.ringSize;
    const expected = total / DIGIT_COUNT;

    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      const count = this.rollingCounts[digit];
      const frequency = total ? (count / total) * 100 : 0;
      const delta = count - expected;
      if (total > 0) chiSquare += (delta * delta) / expected;
      if (count > 0 && total > 0) {
        const probability = count / total;
        klDivergence += probability * Math.log(probability * DIGIT_COUNT);
      }
      rankedDigits.push({
        digit,
        mastery: Math.max(0, Math.min(100, this.expertOutput[digit] * 100)),
        frequency,
        gap: this.gaps[digit],
      });
    }

    rankedDigits.sort((a, b) => b.mastery - a.mastery || b.frequency - a.frequency);
    const hotDigits = new Array<number>(5);
    for (let i = 0; i < 5; i++) {
      hotDigits[i] = rankedDigits[i].digit;
      topFiveCount += this.rollingCounts[hotDigits[i]];
    }

    return {
      rankedDigits,
      hotDigits,
      topFiveShare: total ? (topFiveCount / total) * 100 : 0,
      chiSquare,
      klDivergence,
      totalTicks: this.ticks,
    };
  }

  private resetEvidence(): void {
    this.ultra.fill(0);
    this.fast.fill(0);
    this.base.fill(0);
    this.rollingCounts.fill(0);
    this.ring.fill(0);
    this.gaps.fill(0);
    this.hazardTrials.fill(0);
    this.hazardHits.fill(0);
    this.unigram.fill(0);
    this.bigram.fill(0);
    this.trigram.fill(0);
    this.parity.fill(0);
    this.halfBoard.fill(0);
    this.previous = -1;
    this.previousPrevious = -1;
    this.previousPreviousPrevious = -1;
    this.ringSize = 0;
    this.ringHead = 0;
    this.ticks = 0;
  }

  private updateExpertWeights(actualDigit: number): void {
    let total = 0;
    for (let expert = 0; expert < EXPERT_COUNT; expert++) {
      const probability = Math.max(
        0.0001,
        this.expertPredictions[expert * DIGIT_COUNT + actualDigit]
      );
      this.expertWeights[expert] *= Math.exp(LEARNING_RATE * Math.log(probability));
      total += this.expertWeights[expert];
    }
    if (total > 0) {
      for (let expert = 0; expert < EXPERT_COUNT; expert++) {
        this.expertWeights[expert] /= total;
      }
    }
  }

  private refreshExpertPredictions(): void {
    let ultraTotal = 0;
    let fastTotal = 0;
    let baseTotal = 0;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      ultraTotal += this.ultra[digit];
      fastTotal += this.fast[digit];
      baseTotal += this.base[digit];
    }
    const decayPriorTotal = DIGIT_COUNT * 0.1;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] =
        ultraTotal + fastTotal + baseTotal === 0
          ? 1 / DIGIT_COUNT
          : 0.3 * ((this.ultra[digit] + 0.1) / (ultraTotal + decayPriorTotal)) +
            0.35 * ((this.fast[digit] + 0.1) / (fastTotal + decayPriorTotal)) +
            0.35 * ((this.base[digit] + 0.1) / (baseTotal + decayPriorTotal));
    }
    this.copyExpert(0);

    let hazardTotal = 0;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      const gap = Math.min(this.gaps[digit], MAX_GAP);
      this.expertScratch[digit] =
        (this.hazardHits[gap] + 1) / (this.hazardTrials[gap] + DIGIT_COUNT);
      hazardTotal += this.expertScratch[digit];
    }
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] /= hazardTotal;
    }
    this.copyExpert(1);

    this.buildMarkovPrediction();

    let parityTotal = this.parity[0] + this.parity[1];
    let halfTotal = this.halfBoard[0] + this.halfBoard[1];
    if (parityTotal === 0) parityTotal = 2;
    if (halfTotal === 0) halfTotal = 2;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      const parityCount = this.parity[digit & 1] || 1;
      const halfCount = this.halfBoard[digit < 5 ? 0 : 1] || 1;
      this.expertScratch[digit] =
        (parityCount / parityTotal) * (halfCount / halfTotal) * 2;
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(3);

    let structuralTotal = 0;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] = this.rollingCounts[digit] + 1;
      structuralTotal += this.expertScratch[digit];
    }
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] /= structuralTotal;
    }
    this.copyExpert(4);

    this.combineExperts();
  }

  private copyExpert(expert: number): void {
    const offset = expert * DIGIT_COUNT;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertPredictions[offset + digit] = this.expertScratch[digit];
    }
  }

  private buildMarkovPrediction(): void {
    let unigramTotal = 0;
    let bigramTotal = 0;
    let trigramTotal = 0;
    const unigramOffset = Math.max(0, this.previous) * DIGIT_COUNT;
    const bigramOffset =
      Math.max(0, this.previousPrevious) * DIGIT_COUNT * DIGIT_COUNT +
      Math.max(0, this.previous) * DIGIT_COUNT;
    const trigramOffset =
      ((Math.max(0, this.previousPreviousPrevious) * DIGIT_COUNT +
        Math.max(0, this.previousPrevious)) *
        DIGIT_COUNT +
        Math.max(0, this.previous)) *
      DIGIT_COUNT;

    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      unigramTotal += this.unigram[unigramOffset + digit];
      bigramTotal += this.bigram[bigramOffset + digit];
      trigramTotal += this.trigram[trigramOffset + digit];
    }

    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] =
        (this.trigram[trigramOffset + digit] + 1) / (trigramTotal + DIGIT_COUNT);
      if (this.ticks > 3 && trigramTotal > 0) {
        this.expertScratch[digit] =
          0.6 * this.expertScratch[digit] +
          0.3 *
            ((this.bigram[bigramOffset + digit] + 1) /
              (bigramTotal + DIGIT_COUNT)) +
          0.1 *
            ((this.unigram[unigramOffset + digit] + 1) /
              (unigramTotal + DIGIT_COUNT));
      } else {
        this.expertScratch[digit] =
          0.7 *
            ((this.bigram[bigramOffset + digit] + 1) /
              (bigramTotal + DIGIT_COUNT)) +
          0.3 *
            ((this.unigram[unigramOffset + digit] + 1) /
              (unigramTotal + DIGIT_COUNT));
      }
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(2);
  }

  private combineExperts(): void {
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      let weighted = 0;
      for (let expert = 0; expert < EXPERT_COUNT; expert++) {
        weighted +=
          this.expertWeights[expert] *
          this.expertPredictions[expert * DIGIT_COUNT + digit];
      }
      this.expertOutput[digit] = weighted;
    }
    normalize(this.expertOutput, this.expertOutput);
  }

  private loadWeights(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      const stored = localStorage.getItem(this.storageKey);
      if (!stored) return;
      const values: unknown = JSON.parse(stored);
      if (!Array.isArray(values) || values.length !== EXPERT_COUNT) return;
      let total = 0;
      for (let i = 0; i < EXPERT_COUNT; i++) {
        const weight = values[i];
        if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) return;
        this.expertWeights[i] = weight;
        total += weight;
      }
      if (total > 0) {
        for (let i = 0; i < EXPERT_COUNT; i++) this.expertWeights[i] /= total;
      }
    } catch (error) {
      console.warn('[HotDigitTracker] could not restore expert weights', error);
    }
  }

  private persistWeights(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(this.storageKey, JSON.stringify(Array.from(this.expertWeights)));
    } catch (error) {
      console.warn('[HotDigitTracker] could not persist expert weights', error);
    }
  }
}

export { digitFromPrice };
