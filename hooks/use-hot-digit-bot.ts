'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { isDerivApiError } from '@deriv/core';
import type { ActiveSymbol, DerivWS, BuyResponse, TicksHistoryResponse, Tick } from '@deriv/core';
import { HotDigitTracker, digitFromPrice } from '@/lib/hot-digit-tracker';
import type { HotDigitSnapshot } from '@/lib/hot-digit-tracker';
import { pipSizeFromPip } from '@/lib/digit-stats';

const MIN_TOTAL_STAKE = 2.45;
const DEFAULT_TOTAL_STAKE = 3.5;
const LEG_COUNT = 7;
const BUY_STAGGER_MS = 100;
const ROUND_COOLDOWN_MS = 4200;
const RATE_LIMIT_BACKOFF_MS = 4000;

interface SessionStats {
  totalTrades: number;
  wins: number;
  losses: number;
  netProfit: number;
}

interface BasketState {
  symbol: string;
  legStake: number;
  contracts: Map<number, { digit: number; cost: number; expectedPayout: number }>;
  settledContractIds: Set<number>;
  buying: boolean;
  totalCost: number;
  totalPayout: number;
  failures: number;
}

interface HotDigitBotParams {
  ws: DerivWS | null;
  isConnected: boolean;
  isAuthenticated: boolean;
  activeSymbol: ActiveSymbol | null;
}

const emptySnapshot: HotDigitSnapshot = {
  rankedDigits: Array.from({ length: 10 }, (_, digit) => ({
    digit,
    mastery: 10,
    frequency: 0,
    gap: 0,
  })),
  hotDigits: [0, 1, 2, 3, 4, 5, 6],
  topFiveShare: 0,
  topSevenShare: 0,
  calibratedHot7Prob: 0,
  cold3MaxProb: 0,
  calibratedEdge: 0,
  recentHot7HitsInLast2: 0,
  shadowHot7HitRate20: 0,
  entryScore: 0,
  chiSquare: 0,
  klDivergence: 0,
  totalTicks: 0,
};

function roundStake(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function isRateLimitError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.toLowerCase().includes('rate limit') ||
    (isDerivApiError(error) && error.code.toLowerCase().includes('ratelimit'))
  );
}

export function useHotDigitBot({
  ws,
  isConnected,
  isAuthenticated,
  activeSymbol,
}: HotDigitBotParams) {
  const [snapshot, setSnapshot] = useState<HotDigitSnapshot>(emptySnapshot);
  const [historyReady, setHistoryReady] = useState(false);
  const [running, setRunning] = useState(false);
  const [totalStake, setTotalStake] = useState(String(DEFAULT_TOTAL_STAKE));
  const [takeProfit, setTakeProfit] = useState('10');
  const [stopLoss, setStopLoss] = useState('10');
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const [stats, setStats] = useState<SessionStats>({
    totalTrades: 0,
    wins: 0,
    losses: 0,
    netProfit: 0,
  });
  const [openLegs, setOpenLegs] = useState(0);

  const trackerRef = useRef<HotDigitTracker | null>(null);
  const trackerSymbolRef = useRef('');
  const activeSymbolRef = useRef(activeSymbol?.underlying_symbol ?? '');
  const pipSizeRef = useRef(activeSymbol ? pipSizeFromPip(activeSymbol.pip_size) : 2);
  const historyLoadedRef = useRef(false);
  const historyReadyRef = useRef(false);
  const runningRef = useRef(false);
  const lastTickRef = useRef<Tick | null>(null);
  const basketRef = useRef<BasketState | null>(null);
  const contractStreamRef = useRef<{ ws: DerivWS; subscriptionId: string } | null>(null);
  const contractStreamTokenRef = useRef(0);
  const contractStreamReadyRef = useRef(false);
  const queuedTicksRef = useRef<Array<{ quote: number; epoch: number }>>([]);
  const historyBoundaryRef = useRef({ epoch: 0, quote: Number.NaN, skipped: false });
  const lastRoundStartRef = useRef(0);
  const entryTicksAfterCooldownRef = useRef(0);
  const coldStreakShieldRef = useRef(false);
  const coldShieldWaitTicksRef = useRef(0);
  const coldShieldReadyRef = useRef(false);
  const stakeRef = useRef(totalStake);
  const takeProfitRef = useRef(takeProfit);
  const stopLossRef = useRef(stopLoss);
  const snapshotRef = useRef(snapshot);
  const executeBasketRef = useRef<(digits: number[], entryMessage?: string) => void>(() => {});
  const publishSnapshotRef = useRef<() => void>(() => {});
  const finalizeBasketRef = useRef<() => void>(() => {});

  const cleanupContractStream = useCallback(() => {
    contractStreamTokenRef.current++;
    contractStreamReadyRef.current = false;
    const stream = contractStreamRef.current;
    contractStreamRef.current = null;
    if (!stream) return;
    void stream.ws.send({ forget: stream.subscriptionId }).catch((forgetError: unknown) => {
      console.warn('[useHotDigitBot] could not forget account contract stream', forgetError);
    });
  }, []);

  activeSymbolRef.current = activeSymbol?.underlying_symbol ?? '';
  pipSizeRef.current = activeSymbol ? pipSizeFromPip(activeSymbol.pip_size) : 2;
  stakeRef.current = totalStake;
  takeProfitRef.current = takeProfit;
  stopLossRef.current = stopLoss;
  snapshotRef.current = snapshot;

  const stop = useCallback(() => {
    runningRef.current = false;
    setRunning(false);
    if (!basketRef.current) cleanupContractStream();
    setStatusMessage('ATM stopped.');
  }, [cleanupContractStream]);

  const resetStats = useCallback(() => {
    setStats({ totalTrades: 0, wins: 0, losses: 0, netProfit: 0 });
    setStatusMessage('');
  }, []);

  const start = useCallback(() => {
    if (!isAuthenticated) {
      setError('Log in to enable real-money ATM trading.');
      return;
    }
    if (!ws || !isConnected || !activeSymbol) {
      setError('Waiting for the Deriv connection and active symbol.');
      return;
    }
    const stake = Number(stakeRef.current);
    if (!Number.isFinite(stake) || stake < MIN_TOTAL_STAKE) {
      setError('Total stake must be at least $2.45.');
      return;
    }
    if (![takeProfitRef.current, stopLossRef.current].every((value) => {
      const amount = Number(value);
      return Number.isFinite(amount) && amount > 0;
    })) {
      setError('Take Profit and Stop Loss must both be greater than $0.');
      return;
    }
    if (basketRef.current) {
      setError('The current 7-leg basket is still settling.');
      return;
    }
    if (runningRef.current) return;
    setError(null);
    if (!historyReadyRef.current && snapshotRef.current.totalTicks < 5) {
      setStatusMessage(`Warming up (${snapshotRef.current.totalTicks}/5 ticks)...`);
    }
    lastRoundStartRef.current = 0;
    entryTicksAfterCooldownRef.current = 0;
    runningRef.current = true;
    setRunning(true);
    contractStreamReadyRef.current = false;
    const streamToken = ++contractStreamTokenRef.current;
    void ws
      .send<{ subscription?: { id?: string } }>({
        proposal_open_contract: 1,
        subscribe: 1,
      })
      .then((response) => {
        const subscriptionId = response.subscription?.id;
        if (streamToken !== contractStreamTokenRef.current || !runningRef.current) {
          if (subscriptionId) {
            void ws.send({ forget: subscriptionId }).catch((forgetError: unknown) => {
              console.warn('[useHotDigitBot] could not forget stale account contract stream', forgetError);
            });
          }
          return;
        }
        if (!subscriptionId) {
          runningRef.current = false;
          setRunning(false);
          setError('Deriv did not return an account contract stream subscription.');
          setStatusMessage('Unable to monitor purchased contracts; ATM stopped.');
          return;
        }
        contractStreamRef.current = { ws, subscriptionId };
        contractStreamReadyRef.current = true;
        if (historyReadyRef.current || snapshotRef.current.totalTicks >= 5) {
          setStatusMessage(
            coldStreakShieldRef.current
              ? `Post-loss shield: waiting for HOT 7 hit + ColdMax <= 8.5% (${coldShieldWaitTicksRef.current}/5t)...`
              : 'Scanning entry edge...'
          );
        }
      })
      .catch((streamError: unknown) => {
        if (streamToken !== contractStreamTokenRef.current) return;
        runningRef.current = false;
        setRunning(false);
        const message =
          streamError instanceof Error ? streamError.message : 'Unable to open the account contract stream.';
        setError(message);
        setStatusMessage(`Unable to monitor contracts: ${message}`);
      });
  }, [activeSymbol, isAuthenticated, isConnected, ws]);

  const publishSnapshot = useCallback(() => {
    const next = trackerRef.current?.snapshot();
    if (!next) return;
    snapshotRef.current = next;
    setSnapshot(next);
  }, []);
  publishSnapshotRef.current = publishSnapshot;

  const finalizeBasket = useCallback(() => {
    const basket = basketRef.current;
    if (!basket || basket.buying || basket.contracts.size === 0) return;
    if (basket.settledContractIds.size !== basket.contracts.size) return;

    const actualTotalCost = roundStake(basket.totalCost);
    const netProfit = roundStake(basket.totalPayout - actualTotalCost);
    if (netProfit <= 0) {
      coldStreakShieldRef.current = true;
      coldShieldWaitTicksRef.current = 0;
      coldShieldReadyRef.current = false;
    }
    setStatusMessage(`Settled: ${netProfit > 0 ? '+' : ''}$${netProfit.toFixed(2)}`);
    setStats((current) => ({
      totalTrades: current.totalTrades + 1,
      wins: current.wins + (netProfit > 0 ? 1 : 0),
      losses: current.losses + (netProfit <= 0 ? 1 : 0),
      netProfit: roundStake(current.netProfit + netProfit),
    }));

    basketRef.current = null;
    setOpenLegs(0);
    const nextProfit = roundStake(stats.netProfit + netProfit);
    const takeProfitAmount = Number(takeProfitRef.current);
    const stopLossAmount = Number(stopLossRef.current);
    if (
      (Number.isFinite(takeProfitAmount) && takeProfitAmount > 0 && nextProfit >= takeProfitAmount) ||
      (Number.isFinite(stopLossAmount) && stopLossAmount > 0 && nextProfit <= -stopLossAmount)
    ) {
      runningRef.current = false;
      setRunning(false);
      setError(nextProfit >= takeProfitAmount ? 'Take Profit reached; ATM stopped.' : 'Stop Loss reached; ATM stopped.');
      cleanupContractStream();
    } else if (basket.contracts.size < LEG_COUNT || basket.failures > 0) {
      runningRef.current = false;
      setRunning(false);
      setError(`Only ${basket.contracts.size} of ${LEG_COUNT} basket legs were purchased. ATM stopped.`);
      cleanupContractStream();
    } else if (!runningRef.current) {
      cleanupContractStream();
    }
  }, [cleanupContractStream, stats.netProfit]);
  finalizeBasketRef.current = finalizeBasket;

  const executeBasket = useCallback(
    (digits: number[], entryMessage?: string) => {
      if (!ws || !isConnected || !activeSymbolRef.current || basketRef.current) return;
      const stakeAmount = Number(stakeRef.current);
      if (!Number.isFinite(stakeAmount) || stakeAmount < MIN_TOTAL_STAKE) {
        runningRef.current = false;
        setRunning(false);
        cleanupContractStream();
        setError('Total stake must be at least $2.45.');
        return;
      }

      const legStake = roundStake(stakeAmount / LEG_COUNT);
      const symbol = activeSymbolRef.current;
      const basket: BasketState = {
        symbol,
        legStake,
        contracts: new Map(),
        settledContractIds: new Set(),
        buying: true,
        totalCost: 0,
        totalPayout: 0,
        failures: 0,
      };
      basketRef.current = basket;
      lastRoundStartRef.current = Date.now();
      setError(null);
      setOpenLegs(LEG_COUNT);
      setStatusMessage(
        entryMessage ?? `Buying 7 HOT digits [${digits.join(', ')}]...`
      );

      const buyLeg = async (digit: number): Promise<BuyResponse> => {
        while (true) {
          try {
            return await ws.send<BuyResponse>({
              buy: 1,
              price: legStake,
              parameters: {
                amount: legStake,
                basis: 'stake',
                contract_type: 'DIGITMATCH',
                currency: 'USD',
                duration: 1,
                duration_unit: 't',
                underlying_symbol: symbol,
                barrier: String(digit),
              },
            });
          } catch (buyError: unknown) {
            if (!isRateLimitError(buyError)) throw buyError;
            setStatusMessage('Deriv rate limit reached. Retrying in 4 seconds...');
            await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_BACKOFF_MS));
          }
        }
      };

      void Promise.allSettled(
        digits.map(async (digit, index) => {
          if (index > 0) {
            await new Promise((resolve) => setTimeout(resolve, index * BUY_STAGGER_MS));
          }
          const buyResponse = await buyLeg(digit);
          const contractId = buyResponse.buy.contract_id;
          const buyPrice = Number(buyResponse.buy?.buy_price ?? legStake);
          const expectedPayout = Number(buyResponse.buy?.payout ?? 0);
          basket.contracts.set(contractId, {
            digit,
            cost: buyPrice,
            expectedPayout,
          });
          basket.totalCost = roundStake(basket.totalCost + buyPrice);
          return buyResponse;
        })
      )
        .then((purchases) => {
          if (basketRef.current !== basket) return;

          basket.buying = false;
          for (let index = 0; index < purchases.length; index++) {
            const purchase = purchases[index];
            if (purchase.status === 'rejected') {
              basket.failures++;
              const message =
                purchase.reason instanceof Error ? purchase.reason.message : String(purchase.reason);
              setError(message);
              setStatusMessage(`Buy failed for digit ${digits[index]}: ${message}`);
              console.error('[useHotDigitBot] basket leg purchase failed', {
                digit: digits[index],
                error: purchase.reason,
              });
              continue;
            }
          }
          setOpenLegs(basket.contracts.size);

          if (basket.contracts.size === 0) {
            basketRef.current = null;
            setOpenLegs(0);
            runningRef.current = false;
            setRunning(false);
            cleanupContractStream();
            setError(
              (current) => current ?? 'No basket legs were purchased. Check the account and contract limits.'
            );
            setStatusMessage('No basket legs were purchased. Check the account and contract limits.');
            return;
          }
          if (basket.failures > 0) {
            setError(
              (current) => current ?? 'A basket leg failed; ATM will stop after the purchased legs settle.'
            );
          }
          setStatusMessage(
            `Waiting for ${basket.contracts.size} purchased contract${basket.contracts.size === 1 ? '' : 's'} to settle...`
          );
          finalizeBasketRef.current();
        })
        .catch((purchaseError: unknown) => {
          if (basketRef.current !== basket) return;
          basket.buying = false;
          basket.failures++;
          runningRef.current = false;
          setRunning(false);
          const message = purchaseError instanceof Error
            ? purchaseError.message
            : 'Unable to purchase the 7-leg basket.';
          setStatusMessage(`Basket purchase failed: ${message}`);
          setError(`Unable to purchase the 7-leg basket: ${message}`);
          if (basket.contracts.size === 0) {
            basketRef.current = null;
            setOpenLegs(0);
            cleanupContractStream();
          } else {
            finalizeBasketRef.current();
          }
        });
    },
    [cleanupContractStream, isConnected, ws]
  );
  executeBasketRef.current = executeBasket;

  const ingestTick = useCallback((tick: Tick | null) => {
    if (
      !tick ||
      tick === lastTickRef.current ||
      typeof tick.quote !== 'number' ||
      typeof tick.epoch !== 'number' ||
      tick.symbol !== activeSymbolRef.current
    ) {
      return;
    }
    if (trackerSymbolRef.current && trackerSymbolRef.current !== tick.symbol) return;
    lastTickRef.current = tick;

    if (!trackerRef.current) {
      trackerRef.current = new HotDigitTracker(tick.symbol);
      trackerSymbolRef.current = tick.symbol;
    }

    if (!historyLoadedRef.current) {
      const queue = queuedTicksRef.current;
      if (queue.length === 300) queue.shift();
      queue.push({ quote: tick.quote, epoch: tick.epoch });
    } else {
      const boundary = historyBoundaryRef.current;
      if (tick.epoch < boundary.epoch) return;
      if (
        !boundary.skipped &&
        tick.epoch === boundary.epoch &&
        tick.quote === boundary.quote
      ) {
        boundary.skipped = true;
        return;
      }
    }

    const incomingDigit = digitFromPrice(tick.quote, pipSizeRef.current);
    const predictedHot7Hit = snapshotRef.current.hotDigits.includes(incomingDigit);
    trackerRef.current?.ingestPriceTick(tick.quote, pipSizeRef.current);
    publishSnapshotRef.current();

    const current = snapshotRef.current;
    if (coldStreakShieldRef.current) {
      coldShieldWaitTicksRef.current++;
      if (
        predictedHot7Hit &&
        current.recentHot7HitsInLast2 >= 1 &&
        current.cold3MaxProb <= 8.5
      ) {
        coldStreakShieldRef.current = false;
        coldShieldReadyRef.current = true;
      }
    }
    if (!historyReadyRef.current && current.totalTicks >= 150) {
      historyReadyRef.current = true;
      setHistoryReady(true);
    }

    if (runningRef.current) {
      if (current.totalTicks < 5 && !historyReadyRef.current) {
        setStatusMessage(`Warming up (${current.totalTicks}/5 ticks)...`);
      } else if (
        contractStreamReadyRef.current &&
        !basketRef.current &&
        Date.now() - lastRoundStartRef.current >= ROUND_COOLDOWN_MS
      ) {
        const ticksAfterCooldown = entryTicksAfterCooldownRef.current + 1;
        entryTicksAfterCooldownRef.current = ticksAfterCooldown;
        const edge = `${current.calibratedEdge >= 0 ? '+' : ''}${current.calibratedEdge.toFixed(1)}%`;
        const coldMax = `${current.cold3MaxProb.toFixed(1)}%`;
        const shadowRate = `${current.shadowHot7HitRate20.toFixed(0)}%`;
        const entryMetrics =
          `Edge ${edge} | ColdMax ${coldMax} | Shadow ${shadowRate}`;
        const entryMessage = `Entry Gate: ${entryMetrics} -> Striking...`;
        const primaryStrike =
          current.calibratedHot7Prob >= 72.2 &&
          current.cold3MaxProb <= 8.2 &&
          current.recentHot7HitsInLast2 >= 1 &&
          current.shadowHot7HitRate20 >= 68;
        const adaptiveRelease =
          ticksAfterCooldown >= 5 &&
          current.calibratedHot7Prob >= 71.0 &&
          current.cold3MaxProb <= 8.8;
        if (coldStreakShieldRef.current) {
          const waitTicks = coldShieldWaitTicksRef.current;
          const waitProgress = `${Math.min(waitTicks, 5)}/5t${waitTicks > 5 ? '+' : ''}`;
          setStatusMessage(
            `Post-loss shield: waiting for live HOT 7 hit + ColdMax <= 8.5% (${waitProgress}) | ${entryMetrics}`
          );
        } else if (coldShieldReadyRef.current) {
          coldShieldReadyRef.current = false;
          entryTicksAfterCooldownRef.current = 0;
          executeBasketRef.current(current.hotDigits, entryMessage);
        } else if (primaryStrike) {
          entryTicksAfterCooldownRef.current = 0;
          executeBasketRef.current(current.hotDigits, entryMessage);
        } else if (adaptiveRelease) {
          entryTicksAfterCooldownRef.current = 0;
          executeBasketRef.current(current.hotDigits, entryMessage);
        } else {
          setStatusMessage(
            `Scanning entry edge (${edge} / ColdMax ${coldMax}) | Shadow ${shadowRate} (${ticksAfterCooldown}/5t to adaptive release)...`
          );
        }
      }
    }
  }, []);

  useEffect(() => {
    if (!ws || !isConnected) return;

    const unsubscribe = ws.onMessage((data) => {
      if (data.msg_type !== 'proposal_open_contract') return;
      const contract = data.proposal_open_contract as
        | {
            contract_id?: number;
            status?: string;
            is_sold?: number;
            is_expired?: number;
            payout?: number | string;
            profit?: number | string;
          }
        | undefined;
      const basket = basketRef.current;
      if (
        !basket ||
        !contract ||
        typeof contract.contract_id !== 'number' ||
        !basket.contracts.has(contract.contract_id)
      ) {
        return;
      }
      const isClosed =
        !!contract.is_sold || !!contract.is_expired || (contract.status && contract.status !== 'open');
      if (!isClosed || basket.settledContractIds.has(contract.contract_id)) return;

      basket.settledContractIds.add(contract.contract_id);
      const profit = Number(contract.profit ?? 0);
      const expectedPayout =
        basket.contracts.get(contract.contract_id)?.expectedPayout ?? 0;
      const isLoss = contract.status === 'lost' || profit < 0;
      const isWin = !isLoss && (contract.status === 'won' || profit > 0);
      const payout = isWin ? Number(contract.payout ?? expectedPayout) : 0;
      const finalPayout = Number.isFinite(payout) ? payout : 0;
      basket.totalPayout = roundStake(basket.totalPayout + finalPayout);
      setStatusMessage(
        `Settling contracts (${basket.settledContractIds.size}/${basket.contracts.size})...`
      );
      finalizeBasketRef.current();
    });

    return unsubscribe;
  }, [isConnected, ws]);

  useEffect(() => {
    const symbol = activeSymbol?.underlying_symbol;
    if (!ws || !isConnected || !symbol) {
      cleanupContractStream();
      historyLoadedRef.current = false;
      historyReadyRef.current = false;
      trackerSymbolRef.current = '';
      lastTickRef.current = null;
      runningRef.current = false;
      setRunning(false);
      setHistoryReady(false);
      setSnapshot(emptySnapshot);
      return;
    }

    let cancelled = false;
    const pendingTracker = trackerRef.current;
    const tracker =
      pendingTracker && trackerSymbolRef.current === symbol && !historyLoadedRef.current
        ? pendingTracker
        : new HotDigitTracker(symbol);
    const hasPendingTracker = tracker === pendingTracker;
    trackerRef.current = tracker;
    trackerSymbolRef.current = symbol;
    const symbolPipSize = pipSizeFromPip(activeSymbol.pip_size);
    pipSizeRef.current = symbolPipSize;
    historyLoadedRef.current = false;
    historyReadyRef.current = false;
    setHistoryReady(false);
    setSnapshot(tracker.snapshot());
    setError(null);
    if (!hasPendingTracker) queuedTicksRef.current = [];
    historyBoundaryRef.current = { epoch: 0, quote: Number.NaN, skipped: false };
    lastTickRef.current = null;
    runningRef.current = false;
    setRunning(false);

    void ws
      .send<TicksHistoryResponse>({
        ticks_history: symbol,
        count: 150,
        end: 'latest',
        style: 'ticks',
      })
      .then((response) => {
        if (cancelled || trackerRef.current !== tracker) return;
        const prices = response.history?.prices ?? [];
        const times = response.history?.times ?? [];
        const count = Math.min(prices.length, 150);
        const start = prices.length - count;
        tracker.ingestPriceHistory(prices.slice(start), symbolPipSize);
        const lastIndex = prices.length - 1;
        historyBoundaryRef.current = {
          epoch: times[lastIndex] ?? 0,
          quote: prices[lastIndex] ?? Number.NaN,
          skipped: false,
        };
        const queued = queuedTicksRef.current;
        queued.sort((a, b) => a.epoch - b.epoch);
        for (const tick of queued) {
          const boundary = historyBoundaryRef.current;
          if (tick.epoch < boundary.epoch) continue;
          if (
            !boundary.skipped &&
            tick.epoch === boundary.epoch &&
            tick.quote === boundary.quote
          ) {
            boundary.skipped = true;
            continue;
          }
          tracker.ingestPriceTick(tick.quote, symbolPipSize);
        }
        queuedTicksRef.current = [];
        historyLoadedRef.current = true;
        publishSnapshotRef.current();
        const isReady = tracker.snapshot().totalTicks >= 150;
        historyReadyRef.current = isReady;
        setHistoryReady(isReady);
        if (!runningRef.current) {
          setStatusMessage(
            isReady
              ? 'Ready to start ATM.'
              : `Warming up (${tracker.snapshot().totalTicks}/5 live ticks)...`
          );
        }
      })
      .catch((historyError: unknown) => {
        if (cancelled) return;
        const message =
          historyError instanceof Error ? historyError.message : 'Unable to load digit history.';
        setError(`History backfill failed: ${message}`);
        if (!runningRef.current) {
          setStatusMessage(`History unavailable; using live ticks. ${message}`);
        }
      });

    return () => {
      cancelled = true;
      if (runningRef.current) {
        runningRef.current = false;
        setRunning(false);
      }
      cleanupContractStream();
      historyLoadedRef.current = false;
      historyReadyRef.current = false;
      setHistoryReady(false);
      lastTickRef.current = null;
    };
  }, [activeSymbol?.underlying_symbol, activeSymbol?.pip_size, cleanupContractStream, isConnected, ws]);

  const status =
    !isConnected
      ? 'Waiting for Deriv connection...'
      : !activeSymbol
        ? 'Waiting for an active trading symbol...'
        : running && snapshot.totalTicks < 5 && !historyReady
          ? `Warming up (${snapshot.totalTicks}/5 ticks)...`
          : statusMessage || (!historyReady && snapshot.totalTicks < 5
            ? `Warming up (${snapshot.totalTicks}/5 ticks)...`
            : 'Ready to start ATM.');
  const minimumStake = MIN_TOTAL_STAKE;
  const legStake = roundStake((Number(totalStake) || DEFAULT_TOTAL_STAKE) / LEG_COUNT);
  const actualTotalCost = roundStake(legStake * LEG_COUNT);

  return {
    snapshot,
    historyReady,
    running,
    status,
    totalStake,
    setTotalStake,
    takeProfit,
    setTakeProfit,
    stopLoss,
    setStopLoss,
    error,
    stats,
    openLegs,
    minimumStake,
    legStake,
    actualTotalCost,
    start,
    stop,
    resetStats,
    ingestTick,
  };
}

export type HotDigitBotState = ReturnType<typeof useHotDigitBot>;
