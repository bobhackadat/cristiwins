const DIGIT_COUNT = 10;
const HISTORY_SIZE = 150;
const MAX_GAP = 30;
const EXPERT_COUNT = 6;
const LEARNING_RATE = 0.12;
const PERSIST_EVERY = 25;
const DIRICHLET_STRENGTH = 10;
const DECAY_ULTRA = 0.92;
const DECAY_FAST = 0.96;
const DECAY_WAVE = 0.985;
const DECAY_STRUCTURAL = 0.993;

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
  private readonly wave = new Float64Array(DIGIT_COUNT);
  private readonly structural = new Float64Array(DIGIT_COUNT);
  private ultraTotal = 0;
  private fastTotal = 0;
  private waveTotal = 0;
  private structuralTotal = 0;
  private readonly rollingCounts = new Uint16Array(DIGIT_COUNT);
  private readonly ring = new Uint8Array(HISTORY_SIZE);
  private readonly gaps = new Uint8Array(DIGIT_COUNT);
  private readonly hazardTrials = new Float64Array(MAX_GAP + 1);
  private readonly hazardHits = new Float64Array(MAX_GAP + 1);
  private readonly transitions0 = new Float64Array(DIGIT_COUNT);
  private readonly transitions1 = new Float64Array(DIGIT_COUNT * DIGIT_COUNT);
  private readonly transitions2 = new Float64Array(DIGIT_COUNT ** 3);
  private readonly transitions3 = new Float64Array(DIGIT_COUNT ** 4);
  private readonly transitions4 = new Float64Array(DIGIT_COUNT ** 5);
  private readonly parity = new Float64Array(2);
  private readonly halfBoard = new Float64Array(2);
  private readonly expertWeights = new Float64Array(EXPERT_COUNT);
  private readonly expertPredictions = new Float64Array(EXPERT_COUNT * DIGIT_COUNT);
  private readonly expertScratch = new Float64Array(DIGIT_COUNT);
  private readonly expertOutput = new Float64Array(DIGIT_COUNT);
  private readonly distributionTotals = new Float64Array(5);
  private readonly storageKey: string;
  private previous = -1;
  private previousPrevious = -1;
  private previousPreviousPrevious = -1;
  private previousFourth = -1;
  private historyDepth = 0;
  private ringSize = 0;
  private ringHead = 0;
  private ticks = 0;

  constructor(symbol: string) {
    this.storageKey = `hd_mastery_v2_${symbol}`;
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

    this.ultraTotal = this.ultraTotal * DECAY_ULTRA + 1;
    this.fastTotal = this.fastTotal * DECAY_FAST + 1;
    this.waveTotal = this.waveTotal * DECAY_WAVE + 1;
    this.structuralTotal = this.structuralTotal * DECAY_STRUCTURAL + 1;
    for (let i = 0; i < DIGIT_COUNT; i++) {
      const isHit = i === digit;
      this.ultra[i] = this.ultra[i] * DECAY_ULTRA + (isHit ? 1 : 0);
      this.fast[i] = this.fast[i] * DECAY_FAST + (isHit ? 1 : 0);
      this.wave[i] = this.wave[i] * DECAY_WAVE + (isHit ? 1 : 0);
      this.structural[i] =
        this.structural[i] * DECAY_STRUCTURAL + (isHit ? 1 : 0);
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

    this.transitions0[digit]++;
    if (this.previous >= 0) {
      this.transitions1[this.previous * DIGIT_COUNT + digit]++;
    }
    if (this.previousPrevious >= 0) {
      const context = this.previousPrevious * DIGIT_COUNT + this.previous;
      this.transitions2[context * DIGIT_COUNT + digit]++;
    }
    if (this.previousPreviousPrevious >= 0) {
      const context =
        ((this.previousPreviousPrevious * DIGIT_COUNT + this.previousPrevious) *
          DIGIT_COUNT +
          this.previous) *
        DIGIT_COUNT;
      this.transitions3[context + digit]++;
    }
    if (this.previousFourth >= 0) {
      const context =
        (((this.previousFourth * DIGIT_COUNT + this.previousPreviousPrevious) *
          DIGIT_COUNT +
          this.previousPrevious) *
          DIGIT_COUNT +
          this.previous) *
        DIGIT_COUNT;
      this.transitions4[context + digit]++;
    }

    this.previousFourth = this.previousPreviousPrevious;
    this.previousPreviousPrevious = this.previousPrevious;
    this.previousPrevious = this.previous;
    this.previous = digit;
    this.historyDepth = Math.min(this.historyDepth + 1, 4);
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
    this.wave.fill(0);
    this.structural.fill(0);
    this.ultraTotal = 0;
    this.fastTotal = 0;
    this.waveTotal = 0;
    this.structuralTotal = 0;
    this.rollingCounts.fill(0);
    this.ring.fill(0);
    this.gaps.fill(0);
    this.hazardTrials.fill(0);
    this.hazardHits.fill(0);
    this.transitions0.fill(0);
    this.transitions1.fill(0);
    this.transitions2.fill(0);
    this.transitions3.fill(0);
    this.transitions4.fill(0);
    this.parity.fill(0);
    this.halfBoard.fill(0);
    this.previous = -1;
    this.previousPrevious = -1;
    this.previousPreviousPrevious = -1;
    this.previousFourth = -1;
    this.historyDepth = 0;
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
    this.distributionTotals[0] = 0;
    this.distributionTotals[1] = 0;
    this.distributionTotals[2] = 0;
    this.distributionTotals[3] = 0;
    this.distributionTotals[4] = 0;
    let skewTotal = 0;
    const expected = this.ringSize / DIGIT_COUNT;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      const acceleration = this.fast[digit] / (this.fastTotal || 1) -
        this.wave[digit] / (this.waveTotal || 1);
      const stallPenalty =
        this.gaps[digit] > 16 && acceleration < 0
          ? Math.min(0.7, (this.gaps[digit] - 16) * 0.035)
          : 0;
      this.expertScratch[digit] = Math.max(
        0.0001,
        0.28 * this.ultra[digit] / (this.ultraTotal || 1) +
          0.27 * this.fast[digit] / (this.fastTotal || 1) +
          0.2 * this.wave[digit] / (this.waveTotal || 1) +
          0.25 * this.structural[digit] / (this.structuralTotal || 1) +
          0.8 * acceleration -
          stallPenalty
      );
      this.distributionTotals[0] += this.expertScratch[digit];
    }
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] /= this.distributionTotals[0];
    }
    this.copyExpert(0);

    let hazardTotal = 0;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      const gap = Math.min(this.gaps[digit], MAX_GAP);
      const hazard =
        (this.hazardHits[gap] + 1) / (this.hazardTrials[gap] + 2);
      let survival = 1;
      for (let age = 0; age < gap; age++) {
        const conditional =
          (this.hazardHits[age] + 1) / (this.hazardTrials[age] + 2);
        survival *= 1 - conditional;
      }
      this.expertScratch[digit] = Math.max(0.0001, survival * hazard);
      hazardTotal += this.expertScratch[digit];
    }
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] /= hazardTotal;
    }
    this.copyExpert(1);

    this.buildMarkovPrediction();

    const parityTotal = this.parity[0] + this.parity[1];
    const halfTotal = this.halfBoard[0] + this.halfBoard[1];
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] =
        ((this.parity[digit & 1] + 1) / (parityTotal + 2)) / 5;
    }
    this.copyExpert(3);

    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] =
        ((this.halfBoard[digit < 5 ? 0 : 1] + 1) / (halfTotal + 2)) / 5;
    }
    this.copyExpert(4);

    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      const residual =
        (this.rollingCounts[digit] - expected) / Math.sqrt(expected + 1);
      this.expertScratch[digit] = residual * residual;
      skewTotal += this.expertScratch[digit];
    }
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] =
        (this.expertScratch[digit] + 0.1) / (skewTotal + 1);
    }
    this.copyExpert(5);

    this.combineExperts();
  }

  private copyExpert(expert: number): void {
    const offset = expert * DIGIT_COUNT;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertPredictions[offset + digit] = this.expertScratch[digit];
    }
  }

  private buildMarkovPrediction(): void {
    const offset1 = Math.max(0, this.previous) * DIGIT_COUNT;
    const offset2 =
      (Math.max(0, this.previousPrevious) * DIGIT_COUNT +
        Math.max(0, this.previous)) *
      DIGIT_COUNT;
    const offset3 =
      ((Math.max(0, this.previousPreviousPrevious) * DIGIT_COUNT +
        Math.max(0, this.previousPrevious)) *
        DIGIT_COUNT +
        Math.max(0, this.previous)) *
      DIGIT_COUNT;
    const offset4 =
      (((Math.max(0, this.previousFourth) * DIGIT_COUNT +
        Math.max(0, this.previousPreviousPrevious)) *
        DIGIT_COUNT +
        Math.max(0, this.previousPrevious)) *
        DIGIT_COUNT +
        Math.max(0, this.previous)) *
      DIGIT_COUNT;
    this.distributionTotals.fill(0);
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.distributionTotals[0] += this.transitions0[digit];
      this.distributionTotals[1] += this.transitions1[offset1 + digit];
      this.distributionTotals[2] += this.transitions2[offset2 + digit];
      this.distributionTotals[3] += this.transitions3[offset3 + digit];
      this.distributionTotals[4] += this.transitions4[offset4 + digit];
      this.expertScratch[digit] =
        (this.transitions0[digit] + 1) / (this.ticks + DIGIT_COUNT);
    }

    if (this.historyDepth >= 1)
      this.backoffMarkov(this.transitions1, offset1, this.distributionTotals[1]);
    if (this.historyDepth >= 2)
      this.backoffMarkov(this.transitions2, offset2, this.distributionTotals[2]);
    if (this.historyDepth >= 3)
      this.backoffMarkov(this.transitions3, offset3, this.distributionTotals[3]);
    if (this.historyDepth >= 4)
      this.backoffMarkov(this.transitions4, offset4, this.distributionTotals[4]);
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(2);
  }

  private backoffMarkov(
    counts: Float64Array,
    offset: number,
    contextTotal: number
  ): void {
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] =
        (counts[offset + digit] +
          DIRICHLET_STRENGTH * this.expertScratch[digit]) /
        (contextTotal + DIRICHLET_STRENGTH);
    }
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
