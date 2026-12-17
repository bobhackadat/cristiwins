'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ActiveSymbol,
  BuyResponse,
  DerivWS,
  Tick,
  TicksHistoryResponse,
} from '@deriv/core';
import { getLastDigit, pipSizeFromPip } from '@/lib/digit-stats';
import { OverZeroTracker } from '@/lib/over-zero-tracker';
import type { OverZeroSnapshot } from '@/lib/over-zero-tracker';

const MINIMUM_STAKE = 0.35;
const DEFAULT_STAKE = 1;
const ROUND_COOLDOWN_MS = 2200;
const EMPTY_SNAPSHOT = new OverZeroTracker().snapshot();

interface SessionStats {
  totalTrades: number;
  wins: number;
  losses: number;
  netProfit: number;
}

interface OpenContract {
  contractId: number;
  buyPrice: number;
}

interface UseOverZeroBotParams {
  ws: DerivWS | null;
  isConnected: boolean;
  isAuthenticated: boolean;
  activeSymbol: ActiveSymbol | null;
}

function roundStake(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function useOverZeroBot({
  ws,
  isConnected,
  isAuthenticated,
  activeSymbol,
}: UseOverZeroBotParams) {
  const [snapshot, setSnapshot] = useState<OverZeroSnapshot>(EMPTY_SNAPSHOT);
  const [historyReady, setHistoryReady] = useState(false);
  const [running, setRunning] = useState(false);
  const [stake, setStake] = useState(DEFAULT_STAKE.toFixed(2));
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
  const [openContracts, setOpenContracts] = useState(0);

  const trackerRef = useRef<OverZeroTracker | null>(null);
  const trackerSymbolRef = useRef('');
  const activeSymbolRef = useRef(activeSymbol?.underlying_symbol ?? '');
  const pipSizeRef = useRef(activeSymbol ? pipSizeFromPip(activeSymbol.pip_size) : 2);
  const historyLoadedRef = useRef(false);
  const historyReadyRef = useRef(false);
  const runningRef = useRef(false);
  const snapshotRef = useRef(snapshot);
  const stakeRef = useRef(stake);
  const takeProfitRef = useRef(takeProfit);
  const stopLossRef = useRef(stopLoss);
  const statsRef = useRef(stats);
  const lastTickKeyRef = useRef('');
  const queuedTicksRef = useRef<Array<{ quote: number; epoch: number }>>([]);
  const historyBoundaryRef = useRef({ epoch: 0, quote: Number.NaN, skipped: false });
  const lastRoundStartRef = useRef(0);
  const purchaseInFlightRef = useRef(false);
  const openContractRef = useRef<OpenContract | null>(null);
  const settledContractIdsRef = useRef(new Set<number>());
  const contractStreamRef = useRef<{ ws: DerivWS; subscriptionId: string } | null>(null);
  const contractStreamTokenRef = useRef(0);
  const contractStreamReadyRef = useRef(false);

  activeSymbolRef.current = activeSymbol?.underlying_symbol ?? '';
  pipSizeRef.current = activeSymbol ? pipSizeFromPip(activeSymbol.pip_size) : 2;
  snapshotRef.current = snapshot;
  stakeRef.current = stake;
  takeProfitRef.current = takeProfit;
  stopLossRef.current = stopLoss;
  statsRef.current = stats;

  const cleanupContractStream = useCallback(() => {
    contractStreamTokenRef.current++;
    contractStreamReadyRef.current = false;
    const stream = contractStreamRef.current;
    contractStreamRef.current = null;
    if (!stream) return;
    void stream.ws.send({ forget: stream.subscriptionId }).catch((forgetError: unknown) => {
      console.warn('[useOverZeroBot] could not forget account contract stream', forgetError);
    });
  }, []);

  const stop = useCallback(() => {
    runningRef.current = false;
    setRunning(false);
    if (!openContractRef.current && !purchaseInFlightRef.current) cleanupContractStream();
    setStatusMessage('ATM stopped.');
  }, [cleanupContractStream]);

  const resetStats = useCallback(() => {
    const nextStats = { totalTrades: 0, wins: 0, losses: 0, netProfit: 0 };
    statsRef.current = nextStats;
    setStats(nextStats);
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
    if (!historyReadyRef.current) {
      setError('Waiting for the 100-tick history to load.');
      setStatusMessage('Loading 100-tick digit history...');
      return;
    }
    const stakeAmount = Number(stakeRef.current);
    if (!Number.isFinite(stakeAmount) || stakeAmount < MINIMUM_STAKE) {
      setError('Stake must be at least $0.35.');
      return;
    }
    if (![takeProfitRef.current, stopLossRef.current].every((value) => {
      const amount = Number(value);
      return Number.isFinite(amount) && amount > 0;
    })) {
      setError('Take Profit and Stop Loss must both be greater than $0.');
      return;
    }
    if (openContractRef.current || purchaseInFlightRef.current) {
      setError('The current Over 0 contract is still settling.');
      return;
    }
    if (runningRef.current) return;

    setError(null);
    setStatusMessage(
      `Waiting for #1 Most Appearing Digit [${snapshotRef.current.topDigit}] (${snapshotRef.current.topPct.toFixed(1)}%)...`
    );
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
              console.warn('[useOverZeroBot] could not forget stale account contract stream', forgetError);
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

  const ingestTick = useCallback((tick: Tick | null) => {
    if (
      !tick ||
      typeof tick.quote !== 'number' ||
      typeof tick.epoch !== 'number' ||
      tick.symbol !== activeSymbolRef.current
    ) {
      return;
    }
    if (trackerSymbolRef.current && trackerSymbolRef.current !== tick.symbol) return;
    const tickKey = `${tick.symbol}:${tick.epoch}:${tick.quote}`;
    if (tickKey === lastTickKeyRef.current) return;
    lastTickKeyRef.current = tickKey;

    if (!trackerRef.current) {
      trackerRef.current = new OverZeroTracker();
      trackerSymbolRef.current = tick.symbol;
    }

    if (!historyLoadedRef.current) {
      const queue = queuedTicksRef.current;
      if (queue.length === 300) queue.shift();
      queue.push({ quote: tick.quote, epoch: tick.epoch });
      return;
    }

    const boundary = historyBoundaryRef.current;
    if (tick.epoch < boundary.epoch) return;
    if (!boundary.skipped && tick.epoch === boundary.epoch && tick.quote === boundary.quote) {
      boundary.skipped = true;
      return;
    }

    const incomingDigit = getLastDigit(tick.quote, pipSizeRef.current);
    trackerRef.current.ingestDigit(incomingDigit);
    publishSnapshot();
    const current = trackerRef.current.snapshot();
    snapshotRef.current = current;
    if (!historyReadyRef.current && current.totalTicks >= 100) {
      historyReadyRef.current = true;
      setHistoryReady(true);
      setError(null);
    }

    if (!runningRef.current || !contractStreamReadyRef.current) return;
    if (!historyReadyRef.current) {
      setStatusMessage(`Warming up (${current.totalTicks}/100 ticks)...`);
      return;
    }

    const topPct = current.topPct.toFixed(1);
    if (purchaseInFlightRef.current || openContractRef.current) return;
    if (Date.now() - lastRoundStartRef.current < ROUND_COOLDOWN_MS) {
      setStatusMessage(
        `Waiting for #1 Most Appearing Digit [${current.topDigit}] (${topPct}%)...`
      );
      return;
    }
    if (incomingDigit !== current.topDigit) {
      setStatusMessage(
        `Waiting for #1 Most Appearing Digit [${current.topDigit}] (${topPct}%)...`
      );
      return;
    }

    const stakeAmount = Number(stakeRef.current);
    const symbol = activeSymbolRef.current;
    if (!Number.isFinite(stakeAmount) || stakeAmount < MINIMUM_STAKE || !symbol || !ws) {
      runningRef.current = false;
      setRunning(false);
      setError('Stake must be at least $0.35 and a trading symbol must be selected.');
      cleanupContractStream();
      return;
    }

    purchaseInFlightRef.current = true;
    lastRoundStartRef.current = Date.now();
    setOpenContracts(1);
    setError(null);
    setStatusMessage(`Digit [${incomingDigit}] appeared! Buying Over 0...`);
    void ws
      .send<BuyResponse>({
        buy: 1,
        price: stakeAmount,
        parameters: {
          amount: stakeAmount,
          basis: 'stake',
          contract_type: 'DIGITOVER',
          currency: 'USD',
          duration: 1,
          duration_unit: 't',
          underlying_symbol: symbol,
          barrier: '0',
        },
      })
      .then((response) => {
        const contractId = response.buy?.contract_id;
        const buyPrice = Number(response.buy?.buy_price ?? stakeAmount);
        if (
          typeof contractId !== 'number' ||
          !Number.isFinite(contractId) ||
          !Number.isFinite(buyPrice) ||
          buyPrice <= 0
        ) {
          throw new Error('Deriv did not return a valid Over 0 contract purchase.');
        }
        openContractRef.current = { contractId, buyPrice: roundStake(buyPrice) };
        setOpenContracts(1);
        setStatusMessage(`Over 0 contract ${contractId} purchased; waiting for settlement...`);
      })
      .catch((buyError: unknown) => {
        const message =
          buyError instanceof Error ? buyError.message : 'Unable to purchase the Over 0 contract.';
        setError(message);
        setStatusMessage(`Over 0 purchase failed: ${message}`);
        setOpenContracts(0);
        runningRef.current = false;
        setRunning(false);
        cleanupContractStream();
      })
      .finally(() => {
        purchaseInFlightRef.current = false;
        if (!runningRef.current && !openContractRef.current) cleanupContractStream();
      });
  }, [cleanupContractStream, publishSnapshot, ws]);

  useEffect(() => {
    if (!ws || !isConnected) return;

    return ws.onMessage((data) => {
      if (data.msg_type !== 'proposal_open_contract') return;
      const contract = data.proposal_open_contract as
        | {
            contract_id?: number;
            status?: string;
            is_sold?: number;
            is_expired?: number;
            payout?: number | string;
          }
        | undefined;
      const openContract = openContractRef.current;
      if (
        !openContract ||
        !contract ||
        contract.contract_id !== openContract.contractId ||
        settledContractIdsRef.current.has(openContract.contractId)
      ) {
        return;
      }
      const isClosed =
        !!contract.is_sold ||
        !!contract.is_expired ||
        (contract.status !== undefined && contract.status !== 'open');
      if (!isClosed) return;

      settledContractIdsRef.current.add(openContract.contractId);
      if (settledContractIdsRef.current.size > 1000) {
        const oldestId = settledContractIdsRef.current.values().next().value;
        if (typeof oldestId === 'number') settledContractIdsRef.current.delete(oldestId);
      }
      const payout = Number(contract.payout ?? 0);
      const netProfit = roundStake((Number.isFinite(payout) ? payout : 0) - openContract.buyPrice);
      const nextStats = {
        totalTrades: statsRef.current.totalTrades + 1,
        wins: statsRef.current.wins + (netProfit > 0 ? 1 : 0),
        losses: statsRef.current.losses + (netProfit <= 0 ? 1 : 0),
        netProfit: roundStake(statsRef.current.netProfit + netProfit),
      };
      statsRef.current = nextStats;
      setStats(nextStats);
      openContractRef.current = null;
      setOpenContracts(0);
      setStatusMessage(`Settled: ${netProfit > 0 ? '+' : ''}$${netProfit.toFixed(2)}`);

      const takeProfitAmount = Number(takeProfitRef.current);
      const stopLossAmount = Number(stopLossRef.current);
      if (
        !Number.isFinite(takeProfitAmount) ||
        takeProfitAmount <= 0 ||
        !Number.isFinite(stopLossAmount) ||
        stopLossAmount <= 0
      ) {
        runningRef.current = false;
        setRunning(false);
        const limitMessage = 'Take Profit and Stop Loss must both be greater than $0.';
        setError(limitMessage);
        setStatusMessage(limitMessage);
      } else if (nextStats.netProfit >= takeProfitAmount || nextStats.netProfit <= -stopLossAmount) {
        runningRef.current = false;
        setRunning(false);
        const reachedTakeProfit = nextStats.netProfit >= takeProfitAmount;
        const limitMessage = reachedTakeProfit
          ? 'Take Profit reached; ATM stopped.'
          : 'Stop Loss reached; ATM stopped.';
        setError(limitMessage);
        setStatusMessage(limitMessage);
      }
      if (!runningRef.current && !purchaseInFlightRef.current) cleanupContractStream();
    });
  }, [cleanupContractStream, isConnected, ws]);

  useEffect(() => {
    const symbol = activeSymbol?.underlying_symbol;
    if (!ws || !isConnected || !symbol) {
      historyLoadedRef.current = false;
      historyReadyRef.current = false;
      trackerRef.current = null;
      trackerSymbolRef.current = '';
      queuedTicksRef.current = [];
      lastTickKeyRef.current = '';
      setHistoryReady(false);
      setSnapshot(EMPTY_SNAPSHOT);
      runningRef.current = false;
      setRunning(false);
      if (!openContractRef.current && !purchaseInFlightRef.current) cleanupContractStream();
      return;
    }

    let cancelled = false;
    const tracker = new OverZeroTracker();
    trackerRef.current = tracker;
    trackerSymbolRef.current = symbol;
    const symbolPipSize = pipSizeFromPip(activeSymbol.pip_size);
    pipSizeRef.current = symbolPipSize;
    historyLoadedRef.current = false;
    historyReadyRef.current = false;
    queuedTicksRef.current = [];
    lastTickKeyRef.current = '';
    historyBoundaryRef.current = { epoch: 0, quote: Number.NaN, skipped: false };
    setHistoryReady(false);
    setSnapshot(tracker.snapshot());
    setError(null);
    runningRef.current = false;
    setRunning(false);
    if (!openContractRef.current && !purchaseInFlightRef.current) cleanupContractStream();

    void ws
      .send<TicksHistoryResponse>({
        ticks_history: symbol,
        count: 100,
        end: 'latest',
        style: 'ticks',
      })
      .then((response) => {
        if (cancelled || trackerRef.current !== tracker) return;
        const prices = response.history?.prices ?? [];
        const times = response.history?.times ?? [];
        const recentPrices = prices.slice(-100);
        const recentTimes = times.slice(-recentPrices.length);
        tracker.ingestHistory(recentPrices, symbolPipSize);
        historyBoundaryRef.current = {
          epoch: recentTimes[recentTimes.length - 1] ?? 0,
          quote: recentPrices[recentPrices.length - 1] ?? Number.NaN,
          skipped: false,
        };
        const queued = queuedTicksRef.current;
        queued.sort((left, right) => left.epoch - right.epoch);
        for (const tick of queued) {
          const boundary = historyBoundaryRef.current;
          if (tick.epoch < boundary.epoch) continue;
          if (!boundary.skipped && tick.epoch === boundary.epoch && tick.quote === boundary.quote) {
            boundary.skipped = true;
            continue;
          }
          tracker.ingestPrice(tick.quote, symbolPipSize);
        }
        queuedTicksRef.current = [];
        historyLoadedRef.current = true;
        historyReadyRef.current = tracker.snapshot().totalTicks >= 100;
        setHistoryReady(historyReadyRef.current);
        publishSnapshot();
        if (prices.length === 0) {
          setError('Deriv returned no tick history for the selected symbol.');
          setStatusMessage('100-tick history is unavailable; warming up from live ticks.');
        } else if (!historyReadyRef.current) {
          setStatusMessage(`Warming up (${tracker.snapshot().totalTicks}/100 ticks)...`);
        } else if (!runningRef.current) {
          setStatusMessage(
            `Waiting for #1 Most Appearing Digit [${tracker.snapshot().topDigit}] (${tracker.snapshot().topPct.toFixed(1)}%)...`
          );
        }
      })
      .catch((historyError: unknown) => {
        if (cancelled) return;
        const message =
          historyError instanceof Error ? historyError.message : 'Unable to load digit history.';
        setError(`History backfill failed: ${message}`);
        setStatusMessage(`History unavailable; ATM cannot start. ${message}`);
        historyLoadedRef.current = true;
        queuedTicksRef.current = [];
      });

    return () => {
      cancelled = true;
      historyLoadedRef.current = false;
      historyReadyRef.current = false;
      setHistoryReady(false);
      if (runningRef.current) {
        runningRef.current = false;
        setRunning(false);
      }
      if (!openContractRef.current && !purchaseInFlightRef.current) cleanupContractStream();
    };
  }, [activeSymbol?.underlying_symbol, activeSymbol?.pip_size, cleanupContractStream, isConnected, publishSnapshot, ws]);

  const status =
    !isConnected
      ? 'Waiting for Deriv connection...'
      : !activeSymbol
        ? 'Waiting for an active trading symbol...'
        : statusMessage ||
          `Waiting for #1 Most Appearing Digit [${snapshot.topDigit}] (${snapshot.topPct.toFixed(1)}%)...`;

  return {
    snapshot,
    historyReady,
    running,
    status,
    stake,
    setStake,
    minimumStake: MINIMUM_STAKE,
    takeProfit,
    setTakeProfit,
    stopLoss,
    setStopLoss,
    error,
    stats,
    openContracts,
    start,
    stop,
    resetStats,
    ingestTick,
  };
}

export type OverZeroBotState = ReturnType<typeof useOverZeroBot>;
