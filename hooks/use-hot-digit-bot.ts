'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActiveSymbol, DerivWS, ProposalResponse, BuyResponse, TicksHistoryResponse } from '@deriv/core';
import { HotDigitTracker, digitFromPrice } from '@/lib/hot-digit-tracker';
import type { HotDigitSnapshot } from '@/lib/hot-digit-tracker';
import { pipSizeFromPip } from '@/lib/digit-stats';

const MIN_TOTAL_STAKE = 1.75;
const DEFAULT_TOTAL_STAKE = 2;
const LEG_COUNT = 5;
const ROUND_COOLDOWN_MS = 2500;

interface SessionStats {
  totalTrades: number;
  wins: number;
  losses: number;
  netProfit: number;
}

interface ContractOutcome {
  won: boolean;
  payout: number;
}

interface BasketState {
  symbol: string;
  contracts: Map<number, { digit: number; cost: number }>;
  outcomes: Map<number, ContractOutcome>;
  subscriptions: Map<number, string>;
  buying: boolean;
  totalCost: number;
  totalPayout: number;
  anyWin: boolean;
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
  hotDigits: [0, 1, 2, 3, 4],
  topFiveShare: 0,
  chiSquare: 0,
  klDivergence: 0,
  totalTicks: 0,
};

function roundStake(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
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
  const basketRef = useRef<BasketState | null>(null);
  const queuedTicksRef = useRef<Array<{ quote: number; epoch: number; id?: string }>>([]);
  const historyBoundaryRef = useRef({ epoch: 0, quote: Number.NaN, skipped: false });
  const lastTickIdRef = useRef('');
  const ticksSinceStartRef = useRef(0);
  const lastRoundStartRef = useRef(0);
  const stakeRef = useRef(totalStake);
  const takeProfitRef = useRef(takeProfit);
  const stopLossRef = useRef(stopLoss);
  const snapshotRef = useRef(snapshot);
  const executeBasketRef = useRef<(digits: number[]) => void>(() => {});
  const publishSnapshotRef = useRef<() => void>(() => {});
  const finalizeBasketRef = useRef<() => void>(() => {});

  activeSymbolRef.current = activeSymbol?.underlying_symbol ?? '';
  pipSizeRef.current = activeSymbol ? pipSizeFromPip(activeSymbol.pip_size) : 2;
  stakeRef.current = totalStake;
  takeProfitRef.current = takeProfit;
  stopLossRef.current = stopLoss;
  snapshotRef.current = snapshot;

  const stop = useCallback(() => {
    runningRef.current = false;
    setRunning(false);
  }, []);

  const start = useCallback(() => {
    if (!isAuthenticated) {
      setError('Log in to enable real-money ATM trading.');
      return;
    }
    if (!ws || !isConnected || !activeSymbol || !historyReadyRef.current) {
      setError('Waiting for the symbol history and live connection.');
      return;
    }
    const stake = Number(stakeRef.current);
    if (!Number.isFinite(stake) || stake < MIN_TOTAL_STAKE) {
      setError('Total stake must be at least $1.75.');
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
      setError('The current 5-leg basket is still settling.');
      return;
    }
    setError(null);
    ticksSinceStartRef.current = 0;
    lastRoundStartRef.current = 0;
    runningRef.current = true;
    setRunning(true);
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
    if (basket.outcomes.size !== basket.contracts.size) return;

    const netProfit = roundStake(basket.totalPayout - basket.totalCost);
    setStats((current) => ({
      totalTrades: current.totalTrades + 1,
      wins: current.wins + (basket.anyWin ? 1 : 0),
      losses: current.losses + (basket.anyWin ? 0 : 1),
      netProfit: roundStake(current.netProfit + netProfit),
    }));

    for (const [contractId, subscriptionId] of basket.subscriptions) {
      void ws?.send({ forget: subscriptionId }).catch((forgetError: unknown) => {
        console.warn('[useHotDigitBot] could not forget settled contract stream', {
          contractId,
          error: forgetError,
        });
      });
    }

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
    } else if (basket.failures > 0) {
      runningRef.current = false;
      setRunning(false);
      setError(`Only ${basket.contracts.size} of 5 basket legs were purchased. ATM stopped.`);
    }
  }, [stats.netProfit, ws]);
  finalizeBasketRef.current = finalizeBasket;

  const executeBasket = useCallback(
    (digits: number[]) => {
      if (!ws || !isConnected || !activeSymbolRef.current || basketRef.current) return;
      const stakeAmount = Number(stakeRef.current);
      if (!Number.isFinite(stakeAmount) || stakeAmount < MIN_TOTAL_STAKE) {
        runningRef.current = false;
        setRunning(false);
        setError('Total stake must be at least $1.75.');
        return;
      }

      const legStake = roundStake(stakeAmount / LEG_COUNT);
      const symbol = activeSymbolRef.current;
      const basket: BasketState = {
        symbol,
        contracts: new Map(),
        outcomes: new Map(),
        subscriptions: new Map(),
        buying: true,
        totalCost: 0,
        totalPayout: 0,
        anyWin: false,
        failures: 0,
      };
      basketRef.current = basket;
      lastRoundStartRef.current = Date.now();
      setError(null);
      setOpenLegs(LEG_COUNT);

      void Promise.all(
        digits.map((digit) =>
          ws.send<ProposalResponse>({
            proposal: 1,
            amount: legStake,
            basis: 'stake',
            contract_type: 'DIGITMATCH',
            currency: 'USD',
            duration: 1,
            duration_unit: 't',
            underlying_symbol: symbol,
            barrier: String(digit),
          })
        )
      )
        .then(async (proposals) => {
          if (basketRef.current !== basket) return;
          const purchases = await Promise.allSettled(
            proposals.map((proposal) =>
              ws.send<BuyResponse>({
                buy: proposal.proposal.id,
                price: String(proposal.proposal.ask_price),
              })
            )
          );
          if (basketRef.current !== basket) return;

          basket.buying = false;
          const purchased: Array<{ contractId: number; digit: number }> = [];
          for (let index = 0; index < purchases.length; index++) {
            const purchase = purchases[index];
            if (purchase.status === 'rejected') {
              basket.failures++;
              console.error('[useHotDigitBot] basket leg purchase failed', {
                digit: digits[index],
                error: purchase.reason,
              });
              continue;
            }

            const { contract_id: contractId, buy_price: buyPrice } = purchase.value.buy;
            basket.contracts.set(contractId, {
              digit: digits[index],
              cost: Number(buyPrice),
            });
            basket.totalCost = roundStake(basket.totalCost + Number(buyPrice));
            purchased.push({ contractId, digit: digits[index] });
          }
          setOpenLegs(basket.contracts.size);

          const watches = await Promise.allSettled(
            purchased.map(async ({ contractId }) => {
              const response = await ws.send<{
                subscription?: { id?: string };
              }>({
                proposal_open_contract: 1,
                contract_id: contractId,
                subscribe: 1,
              });
              return { contractId, subscriptionId: response.subscription?.id };
            })
          );
          for (let index = 0; index < watches.length; index++) {
            const watch = watches[index];
            const contractId = purchased[index].contractId;
            if (watch.status === 'rejected') {
              console.error('[useHotDigitBot] contract settlement stream failed', {
                contractId,
                error: watch.reason,
              });
              basket.failures++;
              continue;
            }
            const subscriptionId = watch.value.subscriptionId;
            if (subscriptionId) {
              basket.subscriptions.set(contractId, subscriptionId);
              if (basket.outcomes.has(contractId)) {
                void ws.send({ forget: subscriptionId }).catch((forgetError: unknown) => {
                  console.warn('[useHotDigitBot] could not forget settled contract stream', {
                    contractId,
                    error: forgetError,
                  });
                });
              }
            }
          }

          if (basket.contracts.size === 0) {
            basketRef.current = null;
            setOpenLegs(0);
            runningRef.current = false;
            setRunning(false);
            setError('No basket legs were purchased. Check the account and contract limits.');
            return;
          }
          if (basket.failures > 0) {
            setError('A basket leg failed; ATM will stop after the purchased legs settle.');
          }
          finalizeBasketRef.current();
        })
        .catch((proposalError: unknown) => {
          if (basketRef.current !== basket) return;
          basketRef.current = null;
          setOpenLegs(0);
          runningRef.current = false;
          setRunning(false);
          setError(
            proposalError instanceof Error
              ? `Unable to prepare the 5-leg basket: ${proposalError.message}`
              : 'Unable to prepare the 5-leg basket.'
          );
        });
    },
    [isConnected, ws]
  );
  executeBasketRef.current = executeBasket;

  useEffect(() => {
    if (!ws || !isConnected) return;

    const unsubscribe = ws.onMessage((data) => {
      const tick = data.tick as
        | { quote?: number; epoch?: number; id?: string; symbol?: string }
        | undefined;
      if (
        tick &&
        typeof tick.quote === 'number' &&
        typeof tick.epoch === 'number' &&
        tick.symbol === activeSymbolRef.current
      ) {
        if (trackerSymbolRef.current && trackerSymbolRef.current !== tick.symbol) return;
        if (!historyLoadedRef.current) {
          const queue = queuedTicksRef.current;
          if (queue.length < 300) {
            queue.push({ quote: tick.quote, epoch: tick.epoch, id: tick.id });
          }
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
          if (tick.id && tick.id === lastTickIdRef.current) return;
          lastTickIdRef.current = tick.id ?? '';
          trackerRef.current?.ingestPrice(tick.quote, pipSizeRef.current);
          publishSnapshotRef.current();

          if (!historyReadyRef.current && snapshotRef.current.totalTicks >= 150) {
            historyReadyRef.current = true;
            setHistoryReady(true);
          }

          if (runningRef.current) {
            ticksSinceStartRef.current++;
            const threshold = ticksSinceStartRef.current > 4 ? 51 : 53;
            const current = snapshotRef.current;
            // A balanced ten-digit window can put the top five at exactly 50%.
            const reachesMinimumShare =
              ticksSinceStartRef.current > 5 && current.topFiveShare >= 50;
            if (
              !basketRef.current &&
              Date.now() - lastRoundStartRef.current >= ROUND_COOLDOWN_MS &&
              current.totalTicks >= 150 &&
              (current.topFiveShare >= threshold || reachesMinimumShare)
            ) {
              executeBasketRef.current(current.hotDigits);
            }
          }
        }
      }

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
      if (!isClosed || basket.outcomes.has(contract.contract_id)) return;

      const payout = Number(contract.payout ?? 0);
      const profit = Number(contract.profit ?? 0);
      const won = contract.status === 'won' || profit > 0;
      basket.outcomes.set(contract.contract_id, { won, payout: Number.isFinite(payout) ? payout : 0 });
      basket.totalPayout = roundStake(basket.totalPayout + (Number.isFinite(payout) ? payout : 0));
      basket.anyWin ||= won;
      finalizeBasketRef.current();
    });

    return unsubscribe;
  }, [isConnected, ws]);

  useEffect(() => {
    const symbol = activeSymbol?.underlying_symbol;
    if (!ws || !isConnected || !symbol) {
      historyLoadedRef.current = false;
      historyReadyRef.current = false;
      trackerSymbolRef.current = '';
      runningRef.current = false;
      setRunning(false);
      setHistoryReady(false);
      return;
    }

    let cancelled = false;
    const tracker = new HotDigitTracker(symbol);
    trackerRef.current = tracker;
    trackerSymbolRef.current = symbol;
    const symbolPipSize = pipSizeFromPip(activeSymbol.pip_size);
    pipSizeRef.current = symbolPipSize;
    historyLoadedRef.current = false;
    historyReadyRef.current = false;
    setHistoryReady(false);
    setSnapshot(tracker.snapshot());
    setError(null);
    queuedTicksRef.current = [];
    historyBoundaryRef.current = { epoch: 0, quote: Number.NaN, skipped: false };
    lastTickIdRef.current = '';
    ticksSinceStartRef.current = 0;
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
        const digits = new Array<number>(count);
        for (let i = 0; i < count; i++) {
          digits[i] = digitFromPrice(prices[start + i], symbolPipSize);
        }
        tracker.ingestHistory(digits);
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
          tracker.ingestPrice(tick.quote, symbolPipSize);
          lastTickIdRef.current = tick.id ?? '';
        }
        queuedTicksRef.current = [];
        historyLoadedRef.current = true;
        publishSnapshotRef.current();
        const isReady = tracker.snapshot().totalTicks >= 150;
        historyReadyRef.current = isReady;
        setHistoryReady(isReady);
      })
      .catch((historyError: unknown) => {
        if (cancelled) return;
        setError(
          historyError instanceof Error
            ? `Unable to load digit history: ${historyError.message}`
            : 'Unable to load digit history.'
        );
      });

    return () => {
      cancelled = true;
      if (runningRef.current) {
        runningRef.current = false;
        setRunning(false);
      }
      historyLoadedRef.current = false;
      historyReadyRef.current = false;
      setHistoryReady(false);
    };
  }, [activeSymbol?.underlying_symbol, activeSymbol?.pip_size, isConnected, ws]);

  const minimumStake = MIN_TOTAL_STAKE;
  const legStake = roundStake((Number(totalStake) || DEFAULT_TOTAL_STAKE) / LEG_COUNT);
  const actualTotalCost = roundStake(legStake * LEG_COUNT);

  return {
    snapshot,
    historyReady,
    running,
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
  };
}

export type HotDigitBotState = ReturnType<typeof useHotDigitBot>;
