const DIGIT_COUNT = 10;
const HISTORY_SIZE = 150;
const SHORT_WINDOW = 25;
const MEDIUM_WINDOW = 50;
const MAX_GAP = 30;
const EXPERT_COUNT = 14;
const MOTIF_SLOTS = 512;
const FAST_LEARNING_RATE = 0.28;
const STABLE_LEARNING_RATE = 0.08;
const PERSIST_EVERY = 25;
const DIRICHLET_STRENGTH = 10;
const DECAY_ULTRA = 0.9;
const DECAY_FAST = 0.955;
const DECAY_WAVE = 0.982;
const DECAY_STRUCTURAL = 0.992;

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
  topSevenShare: number;
  recentHot7HitsInLast2: number;
  shadowHot7HitRate20: number;
  entryScore: number;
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
 * Incremental fixed-size digit statistics. Live updates touch only
 * preallocated, fixed-size typed arrays; historical backfill is bounded.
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
  private readonly rolling25 = new Uint8Array(DIGIT_COUNT);
  private readonly rolling50 = new Uint8Array(DIGIT_COUNT);
  private readonly ring = new Uint8Array(HISTORY_SIZE);
  private readonly ring25 = new Uint8Array(SHORT_WINDOW);
  private readonly ring50 = new Uint8Array(MEDIUM_WINDOW);
  private readonly hotPredictionMask = new Uint8Array(DIGIT_COUNT);
  private readonly shadowHitRing = new Uint8Array(20);
  private readonly gaps = new Uint8Array(DIGIT_COUNT);
  private readonly hazardTrials = new Float64Array(MAX_GAP + 1);
  private readonly hazardHits = new Float64Array(MAX_GAP + 1);
  private readonly latentRate = new Float64Array(DIGIT_COUNT);
  private readonly latentVelocity = new Float64Array(DIGIT_COUNT);
  private readonly rateVariance = new Float64Array(DIGIT_COUNT);
  private readonly transitions0 = new Float64Array(DIGIT_COUNT);
  private readonly transitions1 = new Float64Array(DIGIT_COUNT ** 2);
  private readonly transitions2 = new Float64Array(DIGIT_COUNT ** 3);
  private readonly transitions3 = new Float64Array(DIGIT_COUNT ** 4);
  private readonly transitions4 = new Float64Array(DIGIT_COUNT ** 5);
  private readonly transitions5 = new Float64Array(DIGIT_COUNT ** 6);
  private readonly skip1 = new Float64Array(DIGIT_COUNT ** 2);
  private readonly skip2 = new Float64Array(DIGIT_COUNT ** 2);
  private readonly periodicTransitions = new Float64Array(11 * DIGIT_COUNT ** 2);
  private readonly motifKeys = new Int32Array(6 * MOTIF_SLOTS);
  private readonly motifSeen = new Uint8Array(6 * MOTIF_SLOTS);
  private readonly motifCounts = new Float64Array(
    6 * MOTIF_SLOTS * DIGIT_COUNT
  );
  private readonly parity = new Float64Array(2);
  private readonly halfBoard = new Float64Array(2);
  private readonly modulo3 = new Float64Array(3);
  private readonly fastExpertWeights = new Float64Array(EXPERT_COUNT);
  private readonly stableExpertWeights = new Float64Array(EXPERT_COUNT);
  private readonly expertPredictions = new Float64Array(EXPERT_COUNT * DIGIT_COUNT);
  private readonly expertScratch = new Float64Array(DIGIT_COUNT);
  private readonly expertOutput = new Float64Array(DIGIT_COUNT);
  private readonly distributionTotals = new Float64Array(6);
  private readonly storageKey: string;
  private previous = -1;
  private previousPrevious = -1;
  private previousPreviousPrevious = -1;
  private previousFourth = -1;
  private previousFifth = -1;
  private historyDepth = 0;
  private ringSize = 0;
  private ringHead = 0;
  private ring25Size = 0;
  private ring25Head = 0;
  private ring50Size = 0;
  private ring50Head = 0;
  private shadowHitSize = 0;
  private shadowHitHead = 0;
  private shadowHitCount = 0;
  private previousHot7Hit = 0;
  private recentHot7HitsInLast2 = 0;
  private ticks = 0;

  constructor(symbol: string) {
    this.storageKey = `hd_mastery_v4_${symbol}`;
    this.fastExpertWeights.fill(1 / EXPERT_COUNT);
    this.stableExpertWeights.fill(1 / EXPERT_COUNT);
    this.latentRate.fill(1 / DIGIT_COUNT);
    this.rateVariance.fill(0.1);
    this.loadWeights();
    this.refreshExpertPredictions();
    this.refreshHotPredictionMask();
  }

  ingestHistory(digits: readonly number[]): void {
    this.resetEvidence();
    this.refreshExpertPredictions();
    this.refreshHotPredictionMask();
    const start = Math.max(0, digits.length - HISTORY_SIZE);
    for (let i = start; i < digits.length; i++) {
      const digit = digits[i];
      if (Number.isInteger(digit) && digit >= 0 && digit < DIGIT_COUNT) {
        this.ingestDigit(digit, false);
      }
    }
    this.refreshExpertPredictions();
  }

  ingestPrice(price: number, pipSize: number): void {
    const digit = digitFromPrice(price, pipSize);
    if (digit >= 0 && digit < DIGIT_COUNT) this.ingestDigit(digit, true);
  }

  ingestDigit(digit: number, persist = true): void {
    if (!Number.isInteger(digit) || digit < 0 || digit >= DIGIT_COUNT) return;

    const hot7Hit = this.hotPredictionMask[digit];
    if (this.shadowHitSize === this.shadowHitRing.length) {
      this.shadowHitCount -= this.shadowHitRing[this.shadowHitHead];
    } else {
      this.shadowHitSize++;
    }
    this.shadowHitRing[this.shadowHitHead] = hot7Hit;
    this.shadowHitHead = (this.shadowHitHead + 1) % this.shadowHitRing.length;
    this.shadowHitCount += hot7Hit;
    this.recentHot7HitsInLast2 = this.previousHot7Hit + hot7Hit;
    this.previousHot7Hit = hot7Hit;

    this.updateExpertWeights(digit);
    this.recordMotifTransition(digit);
    this.recordPeriodicTransitions(digit);

    if (this.ringSize === HISTORY_SIZE) {
      this.rollingCounts[this.ring[this.ringHead]]--;
    } else {
      this.ringSize++;
    }
    this.ring[this.ringHead] = digit;
    this.ringHead = (this.ringHead + 1) % HISTORY_SIZE;
    this.rollingCounts[digit]++;

    if (this.ring25Size === SHORT_WINDOW) {
      this.rolling25[this.ring25[this.ring25Head]]--;
    } else {
      this.ring25Size++;
    }
    this.ring25[this.ring25Head] = digit;
    this.ring25Head = (this.ring25Head + 1) % SHORT_WINDOW;
    this.rolling25[digit]++;

    if (this.ring50Size === MEDIUM_WINDOW) {
      this.rolling50[this.ring50[this.ring50Head]]--;
    } else {
      this.ring50Size++;
    }
    this.ring50[this.ring50Head] = digit;
    this.ring50Head = (this.ring50Head + 1) % MEDIUM_WINDOW;
    this.rolling50[digit]++;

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

      const prediction = this.latentRate[i] + this.latentVelocity[i];
      const residual = (isHit ? 1 : 0) - prediction;
      const predictedVariance = this.rateVariance[i] + 0.002;
      const measurementVariance = 0.08 + Math.abs(residual) * 0.04;
      const gain = predictedVariance / (predictedVariance + measurementVariance);
      this.latentRate[i] = Math.max(
        0.001,
        Math.min(0.999, prediction + gain * residual)
      );
      this.latentVelocity[i] = Math.max(
        -0.08,
        Math.min(0.08, this.latentVelocity[i] * 0.85 + residual * gain * 0.12)
      );
      this.rateVariance[i] = Math.max(0.001, (1 - gain) * predictedVariance);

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
    const half = digit < 5 ? 0 : 1;
    this.halfBoard[half] = this.halfBoard[half] * 0.99 + 1;
    this.modulo3[digit % 3] = this.modulo3[digit % 3] * 0.99 + 1;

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
        (this.previousPreviousPrevious * DIGIT_COUNT + this.previousPrevious) *
          DIGIT_COUNT +
        this.previous;
      this.transitions3[context * DIGIT_COUNT + digit]++;
      this.skip1[this.previousPreviousPrevious * DIGIT_COUNT + digit]++;
    }
    if (this.previousFourth >= 0) {
      this.skip2[this.previousFourth * DIGIT_COUNT + digit]++;
      const context =
        ((this.previousFourth * DIGIT_COUNT + this.previousPreviousPrevious) *
          DIGIT_COUNT +
          this.previousPrevious) *
          DIGIT_COUNT +
        this.previous;
      this.transitions4[context * DIGIT_COUNT + digit]++;
    }
    if (this.previousFifth >= 0) {
      const context =
        (((this.previousFifth * DIGIT_COUNT + this.previousFourth) *
          DIGIT_COUNT +
          this.previousPreviousPrevious) *
          DIGIT_COUNT +
          this.previousPrevious) *
          DIGIT_COUNT +
        this.previous;
      this.transitions5[context * DIGIT_COUNT + digit]++;
    }

    this.previousFifth = this.previousFourth;
    this.previousFourth = this.previousPreviousPrevious;
    this.previousPreviousPrevious = this.previousPrevious;
    this.previousPrevious = this.previous;
    this.previous = digit;
    this.historyDepth = Math.min(this.historyDepth + 1, 5);
    this.ticks++;
    this.refreshExpertPredictions();
    this.refreshHotPredictionMask();
    if (persist && this.ticks % PERSIST_EVERY === 0) this.persistWeights();
  }

  snapshot(): HotDigitSnapshot {
    const rankedDigits: DigitMastery[] = [];
    let topFiveCount = 0;
    let topSevenCount = 0;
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
    const hotDigits = new Array<number>(7);
    for (let i = 0; i < hotDigits.length; i++) {
      hotDigits[i] = rankedDigits[i].digit;
      topSevenCount += this.rollingCounts[hotDigits[i]];
      if (i < 5) topFiveCount += this.rollingCounts[hotDigits[i]];
    }

    return {
      rankedDigits,
      hotDigits,
      topFiveShare: total ? (topFiveCount / total) * 100 : 0,
      topSevenShare: total ? (topSevenCount / total) * 100 : 0,
      recentHot7HitsInLast2: this.recentHot7HitsInLast2,
      shadowHot7HitRate20: this.shadowHitSize
        ? (this.shadowHitCount / this.shadowHitSize) * 100
        : 0,
      entryScore:
        ((total ? (topSevenCount / total) * 100 : 0) +
          this.recentHot7HitsInLast2 * 50 +
          (this.shadowHitSize
            ? (this.shadowHitCount / this.shadowHitSize) * 100
            : 0)) /
        3,
      chiSquare,
      klDivergence,
      totalTicks: this.ticks,
    };
  }

  private recordMotifTransition(digit: number): void {
    const maxLength = Math.min(7, this.ringSize);
    for (let length = 2; length <= maxLength; length++) {
      let key = 0;
      for (let distance = length; distance >= 1; distance--) {
        const index =
          (this.ringHead - distance + HISTORY_SIZE) % HISTORY_SIZE;
        key = key * DIGIT_COUNT + this.ring[index];
      }

      const group = length - 2;
      const slot = group * MOTIF_SLOTS + ((key * 31 + length) % MOTIF_SLOTS);
      if (!this.motifSeen[slot] || this.motifKeys[slot] !== key) {
        this.motifSeen[slot] = 1;
        this.motifKeys[slot] = key;
        this.motifCounts.fill(0, slot * DIGIT_COUNT, (slot + 1) * DIGIT_COUNT);
      }
      this.motifCounts[slot * DIGIT_COUNT + digit]++;
    }
  }

  private recordPeriodicTransitions(digit: number): void {
    for (let lag = 2; lag <= 12; lag++) {
      const distance = lag - 1;
      if (distance > this.ringSize) continue;
      const index =
        (this.ringHead - distance + HISTORY_SIZE) % HISTORY_SIZE;
      const context = this.ring[index];
      this.periodicTransitions[
        (lag - 2) * DIGIT_COUNT ** 2 + context * DIGIT_COUNT + digit
      ]++;
    }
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
    this.rolling25.fill(0);
    this.rolling50.fill(0);
    this.ring.fill(0);
    this.ring25.fill(0);
    this.ring50.fill(0);
    this.hotPredictionMask.fill(0);
    this.shadowHitRing.fill(0);
    this.gaps.fill(0);
    this.hazardTrials.fill(0);
    this.hazardHits.fill(0);
    this.latentRate.fill(1 / DIGIT_COUNT);
    this.latentVelocity.fill(0);
    this.rateVariance.fill(0.1);
    this.transitions0.fill(0);
    this.transitions1.fill(0);
    this.transitions2.fill(0);
    this.transitions3.fill(0);
    this.transitions4.fill(0);
    this.transitions5.fill(0);
    this.skip1.fill(0);
    this.skip2.fill(0);
    this.periodicTransitions.fill(0);
    this.motifKeys.fill(0);
    this.motifSeen.fill(0);
    this.motifCounts.fill(0);
    this.parity.fill(0);
    this.halfBoard.fill(0);
    this.modulo3.fill(0);
    this.previous = -1;
    this.previousPrevious = -1;
    this.previousPreviousPrevious = -1;
    this.previousFourth = -1;
    this.previousFifth = -1;
    this.historyDepth = 0;
    this.ringSize = 0;
    this.ringHead = 0;
    this.ring25Size = 0;
    this.ring25Head = 0;
    this.ring50Size = 0;
    this.ring50Head = 0;
    this.shadowHitSize = 0;
    this.shadowHitHead = 0;
    this.shadowHitCount = 0;
    this.previousHot7Hit = 0;
    this.recentHot7HitsInLast2 = 0;
    this.ticks = 0;
  }

  private refreshHotPredictionMask(): void {
    this.hotPredictionMask.fill(0);
    for (let rank = 0; rank < 7; rank++) {
      let bestDigit = -1;
      for (let digit = 0; digit < DIGIT_COUNT; digit++) {
        if (this.hotPredictionMask[digit]) continue;
        if (
          bestDigit < 0 ||
          this.expertOutput[digit] > this.expertOutput[bestDigit] ||
          (this.expertOutput[digit] === this.expertOutput[bestDigit] &&
            (this.rollingCounts[digit] > this.rollingCounts[bestDigit] ||
              (this.rollingCounts[digit] === this.rollingCounts[bestDigit] &&
                digit < bestDigit)))
        ) {
          bestDigit = digit;
        }
      }
      if (bestDigit >= 0) this.hotPredictionMask[bestDigit] = 1;
    }
  }

  private updateExpertWeights(actualDigit: number): void {
    let ensembleScore = 0;
    for (let expert = 0; expert < EXPERT_COUNT; expert++) {
      const offset = expert * DIGIT_COUNT;
      const stableWeight = this.stableExpertWeights[expert];
      ensembleScore +=
        0.5 *
        (this.fastExpertWeights[expert] + stableWeight) *
        this.expertPredictions[offset + actualDigit];
    }

    let fastTotal = 0;
    let stableTotal = 0;
    for (let expert = 0; expert < EXPERT_COUNT; expert++) {
      const probability = this.expertPredictions[
        expert * DIGIT_COUNT + actualDigit
      ];
      const reward = probability - ensembleScore;
      this.fastExpertWeights[expert] *= Math.exp(
        FAST_LEARNING_RATE * reward
      );
      this.stableExpertWeights[expert] *= Math.exp(
        STABLE_LEARNING_RATE * reward
      );
      fastTotal += this.fastExpertWeights[expert];
      stableTotal += this.stableExpertWeights[expert];
    }
    if (fastTotal > 0 && stableTotal > 0) {
      for (let expert = 0; expert < EXPERT_COUNT; expert++) {
        this.fastExpertWeights[expert] /= fastTotal;
        this.stableExpertWeights[expert] /= stableTotal;
      }
    }
  }

  private refreshExpertPredictions(): void {
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] = this.ultra[digit] / (this.ultraTotal || 1);
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(0);

    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] = this.fast[digit] / (this.fastTotal || 1);
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(1);

    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] = this.wave[digit] / (this.waveTotal || 1);
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(2);

    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] =
        this.structural[digit] / (this.structuralTotal || 1);
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(3);

    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] = this.latentRate[digit];
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(4);

    const posteriorTotal = this.ringSize + DIGIT_COUNT;
    let hazardTotal = 0;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      const posteriorMean =
        (this.rollingCounts[digit] + 1) / posteriorTotal;
      const posteriorVariance =
        (posteriorMean * (1 - posteriorMean)) / (posteriorTotal + 1);
      this.expertScratch[digit] = Math.max(
        0.0001,
        posteriorMean + 1.645 * Math.sqrt(posteriorVariance)
      );
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(5);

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
      const stallPenalty =
        this.gaps[digit] > 15 && this.latentVelocity[digit] < 0 ? 0.5 : 1;
      this.expertScratch[digit] = Math.max(
        0.0001,
        survival * hazard * stallPenalty
      );
      hazardTotal += this.expertScratch[digit];
    }
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] /= hazardTotal;
    }
    this.copyExpert(11);

    this.buildMarkovPrediction();
    this.buildMotifPrediction();
    this.buildSkipPrediction(this.previousPreviousPrevious, this.skip1, 8);
    this.buildSkipPrediction(this.previousFourth, this.skip2, 9);
    this.buildPeriodicPrediction();

    const parityTotal = this.parity[0] + this.parity[1];
    const halfTotal = this.halfBoard[0] + this.halfBoard[1];
    const moduloTotal = this.modulo3[0] + this.modulo3[1] + this.modulo3[2];
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] =
        ((this.parity[digit & 1] + 1) / (parityTotal + 2)) *
        ((this.halfBoard[digit < 5 ? 0 : 1] + 1) / (halfTotal + 2)) *
        ((this.modulo3[digit % 3] + 1) / (moduloTotal + 3));
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(12);

    const windowTotal25 = this.ring25Size || 1;
    const windowTotal50 = this.ring50Size || 1;
    const windowTotal150 = this.ringSize || 1;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertScratch[digit] =
        0.5 * (this.rolling25[digit] / windowTotal25) +
        0.3 * (this.rolling50[digit] / windowTotal50) +
        0.2 * (this.rollingCounts[digit] / windowTotal150);
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(13);

    this.combineExperts();
  }

  private copyExpert(expert: number): void {
    const offset = expert * DIGIT_COUNT;
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.expertPredictions[offset + digit] = this.expertScratch[digit];
    }
  }

  private buildMotifPrediction(): void {
    let bestLength = 0;
    let bestSlot = -1;
    const maxLength = Math.min(7, this.ringSize);
    for (let length = 2; length <= maxLength; length++) {
      let key = 0;
      for (let distance = length; distance >= 1; distance--) {
        const index =
          (this.ringHead - distance + HISTORY_SIZE) % HISTORY_SIZE;
        key = key * DIGIT_COUNT + this.ring[index];
      }
      const group = length - 2;
      const slot = group * MOTIF_SLOTS + ((key * 31 + length) % MOTIF_SLOTS);
      if (this.motifSeen[slot] && this.motifKeys[slot] === key) {
        let total = 0;
        for (let digit = 0; digit < DIGIT_COUNT; digit++) {
          total += this.motifCounts[slot * DIGIT_COUNT + digit];
        }
        if (total > 0 && length > bestLength) {
          bestLength = length;
          bestSlot = slot;
        }
      }
    }

    if (bestSlot < 0) {
      for (let digit = 0; digit < DIGIT_COUNT; digit++) {
        this.expertScratch[digit] =
          this.expertPredictions[5 * DIGIT_COUNT + digit];
      }
    } else {
      let total = 0;
      for (let digit = 0; digit < DIGIT_COUNT; digit++) {
        total += this.motifCounts[bestSlot * DIGIT_COUNT + digit];
      }
      for (let digit = 0; digit < DIGIT_COUNT; digit++) {
        this.expertScratch[digit] =
          (this.motifCounts[bestSlot * DIGIT_COUNT + digit] +
            DIRICHLET_STRENGTH *
              this.expertPredictions[5 * DIGIT_COUNT + digit]) /
          (total + DIRICHLET_STRENGTH);
      }
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(7);
  }

  private buildPeriodicPrediction(): void {
    this.expertScratch.fill(0);
    let weightTotal = 0;
    for (let lag = 2; lag <= 12; lag++) {
      const distance = lag - 1;
      if (distance > this.ringSize) continue;
      const index =
        (this.ringHead - distance + HISTORY_SIZE) % HISTORY_SIZE;
      const context = this.ring[index];
      const offset =
        (lag - 2) * DIGIT_COUNT ** 2 + context * DIGIT_COUNT;
      let contextTotal = 0;
      for (let digit = 0; digit < DIGIT_COUNT; digit++) {
        contextTotal += this.periodicTransitions[offset + digit];
      }
      const weight = 1 / (1 + 0.15 * (lag - 2));
      weightTotal += weight;
      for (let digit = 0; digit < DIGIT_COUNT; digit++) {
        const prior = this.expertPredictions[5 * DIGIT_COUNT + digit];
        const probability =
          (this.periodicTransitions[offset + digit] +
            DIRICHLET_STRENGTH * prior) /
          (contextTotal + DIRICHLET_STRENGTH);
        this.expertScratch[digit] += weight * probability;
      }
    }
    if (weightTotal === 0) {
      for (let digit = 0; digit < DIGIT_COUNT; digit++) {
        this.expertScratch[digit] =
          this.expertPredictions[5 * DIGIT_COUNT + digit];
      }
    } else {
      for (let digit = 0; digit < DIGIT_COUNT; digit++) {
        this.expertScratch[digit] /= weightTotal;
      }
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(10);
  }

  private buildMarkovPrediction(): void {
    const previous = Math.max(0, this.previous);
    const previousPrevious = Math.max(0, this.previousPrevious);
    const previousThird = Math.max(0, this.previousPreviousPrevious);
    const previousFourth = Math.max(0, this.previousFourth);
    const previousFifth = Math.max(0, this.previousFifth);
    const offset1 = previous * DIGIT_COUNT;
    const offset2 =
      (previousPrevious * DIGIT_COUNT + previous) * DIGIT_COUNT;
    const offset3 =
      ((previousThird * DIGIT_COUNT + previousPrevious) * DIGIT_COUNT +
        previous) *
      DIGIT_COUNT;
    const offset4 =
      (((previousFourth * DIGIT_COUNT + previousThird) * DIGIT_COUNT +
        previousPrevious) *
        DIGIT_COUNT +
        previous) *
      DIGIT_COUNT;
    const offset5 =
      ((((previousFifth * DIGIT_COUNT + previousFourth) * DIGIT_COUNT +
        previousThird) *
        DIGIT_COUNT +
        previousPrevious) *
        DIGIT_COUNT +
        previous) *
      DIGIT_COUNT;

    this.distributionTotals.fill(0);
    for (let digit = 0; digit < DIGIT_COUNT; digit++) {
      this.distributionTotals[0] += this.transitions1[offset1 + digit];
      this.distributionTotals[1] += this.transitions2[offset2 + digit];
      this.distributionTotals[2] += this.transitions3[offset3 + digit];
      this.distributionTotals[3] += this.transitions4[offset4 + digit];
      this.distributionTotals[4] += this.transitions5[offset5 + digit];
      this.expertScratch[digit] =
        (this.transitions0[digit] + 1) / (this.ticks + DIGIT_COUNT);
    }

    if (this.historyDepth >= 1)
      this.backoffMarkov(this.transitions1, offset1, this.distributionTotals[0]);
    if (this.historyDepth >= 2)
      this.backoffMarkov(this.transitions2, offset2, this.distributionTotals[1]);
    if (this.historyDepth >= 3)
      this.backoffMarkov(this.transitions3, offset3, this.distributionTotals[2]);
    if (this.historyDepth >= 4)
      this.backoffMarkov(this.transitions4, offset4, this.distributionTotals[3]);
    if (this.historyDepth >= 5)
      this.backoffMarkov(this.transitions5, offset5, this.distributionTotals[4]);
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(6);
  }

  private buildSkipPrediction(
    contextDigit: number,
    counts: Float64Array,
    expert: number
  ): void {
    let total = 0;
    if (contextDigit >= 0) {
      const offset = contextDigit * DIGIT_COUNT;
      for (let digit = 0; digit < DIGIT_COUNT; digit++) {
        total += counts[offset + digit];
      }
      for (let digit = 0; digit < DIGIT_COUNT; digit++) {
        this.expertScratch[digit] =
          (counts[offset + digit] +
            DIRICHLET_STRENGTH * this.expertPredictions[digit]) /
          (total + DIRICHLET_STRENGTH);
      }
    } else {
      for (let digit = 0; digit < DIGIT_COUNT; digit++) {
        this.expertScratch[digit] = this.expertPredictions[digit];
      }
    }
    normalize(this.expertScratch, this.expertScratch);
    this.copyExpert(expert);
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
        const weight =
          0.5 *
          (this.fastExpertWeights[expert] + this.stableExpertWeights[expert]);
        weighted +=
          weight *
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
      if (!values || typeof values !== 'object') return;
      const saved = values as { fast?: unknown; stable?: unknown };
      this.restoreWeights(saved.fast, this.fastExpertWeights);
      this.restoreWeights(saved.stable, this.stableExpertWeights);
    } catch (error) {
      console.warn('[HotDigitTracker] could not restore expert weights', error);
    }
  }

  private restoreWeights(values: unknown, target: Float64Array): void {
    if (!Array.isArray(values) || values.length !== EXPERT_COUNT) return;
    let total = 0;
    for (let i = 0; i < EXPERT_COUNT; i++) {
      const weight = values[i];
      if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) {
        return;
      }
      total += weight;
    }
    if (total <= 0) return;
    for (let i = 0; i < EXPERT_COUNT; i++) {
      target[i] = values[i] / total;
    }
  }

  private persistWeights(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(
        this.storageKey,
        JSON.stringify({
          fast: Array.from(this.fastExpertWeights),
          stable: Array.from(this.stableExpertWeights),
        })
      );
    } catch (error) {
      console.warn('[HotDigitTracker] could not persist expert weights', error);
    }
  }
}

export { digitFromPrice };
