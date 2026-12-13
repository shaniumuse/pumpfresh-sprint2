// Selective pump.fun replay trader.
//
// Idea: most fresh bonding curves are creator-cluster launches that dump within
// minutes, and the 1%-of-real-reserve order cap plus 125bps curve fees make
// indiscriminate sniping a slow bleed. This bot only buys a launch when the
// opening tape shows broad, independent demand: several distinct non-creator
// buyers spread over multiple slots, little selling and no single dump, a
// creator who put in real but not dominant money and has not sold, enough real
// SOL already in the curve, and a price that has risen moderately (not
// parabolically) with live buy pressure on the last trade. Positions are
// small, never pyramided, and exited fast: take profit, stop loss, trailing
// stop, creator-sell exit, stale exit, flow exit, and a hard time stop.
//
// Guardrails: the run must finish with round trips of at least 0.01 SOL on at
// least 20 coins and drawdown at most 50%. A pacing probe keeps the coin count
// on schedule with tiny round trips on liquid curves, and total exposure is
// capped far below the drawdown limit.
//
// Deterministic: no clock, no randomness, no I/O. Only batch data and state.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const sol = (x: number): bigint => BigInt(Math.round(x * 1e9));

export interface Params {
  minAge: number;
  maxAge: number;
  minBuyers: number;
  minBuys: number;
  maxSellRatio: number;
  minDevBuySol: number;
  maxDevBuySol: number;
  maxBuyerShare: number;
  minRealSol: number;
  maxRealSol: number;
  minRunup: number;
  maxRunup: number;
  flowWindow: number;
  minFlowSol: number;
  stakeSol: number;
  buySlipBps: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  maxHold: number;
  staleSlots: number;
  flowExitSol: number;
  cooldown: number;
  maxEntries: number;
  maxMain: number;
  maxExposureSol: number;
  probeTargetCoins: number;
  probePaceSlots: number;
  probeSol: number;
}

export const PARAMS: Params = {
  minAge: 2,
  maxAge: 30,
  minBuyers: 6,
  minBuys: 8,
  maxSellRatio: 0.1,
  minDevBuySol: 0.1,
  maxDevBuySol: 2.0,
  maxBuyerShare: 0.25,
  minRealSol: 6,
  maxRealSol: 60,
  minRunup: 0.1,
  maxRunup: 0.8,
  flowWindow: 15,
  minFlowSol: 2,
  stakeSol: 0.09,
  buySlipBps: 800,
  takeProfit: 0.35,
  stopLoss: 0.12,
  trailArm: 0.1,
  trailDrop: 0.05,
  maxHold: 250,
  staleSlots: 60,
  flowExitSol: 0.35,
  cooldown: 150,
  maxEntries: 2,
  maxMain: 4,
  maxExposureSol: 1.5,
  probeTargetCoins: 24,
  probePaceSlots: 30000,
  probeSol: 0.012,
};

interface Tape {
  slot: number;
  net: bigint;
  user: Pubkey;
  buy: boolean;
}

interface MintInfo {
  createdSlot: number;
  creator: Pubkey;
  createPrice: number;
  devBuy: bigint;
  devSold: boolean;
  buyers: Map<Pubkey, bigint>;
  buySol: bigint;
  sellSol: bigint;
  maxSell: bigint;
  buySlots: Set<number>;
  buys: number;
  tape: Tape[];
  lastTradeSlot: number;
  lastTradeBuy: boolean;
  entries: number;
  lastExitSlot: number;
  dead: boolean;
}

interface PosInfo {
  entrySlot: number;
  peakValue: bigint;
  probe: boolean;
}

const priceOf = (vq: bigint, vt: bigint): number => (vt === 0n ? 0 : Number(vq) / Number(vt));

// Net SOL a sell of `tokens` would return at the curve's current reserves,
// after the 125bps curve fee (a close enough mark for exit decisions).
function sellValue(vq: bigint, vt: bigint, tokens: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = vq - (vq * vt) / (vt + tokens);
  return gross - (gross * 125n) / 10_000n;
}

export function createStrategy(p: Params = PARAMS) {
  const mints = new Map<Pubkey, MintInfo>();
  const positions = new Map<Pubkey, PosInfo>();
  const roundTripMints = new Set<Pubkey>();
  let firstSlot = -1;
  let probeMint: Pubkey | null = null;

  function flow(info: MintInfo, slot: number): bigint {
    let net = 0n;
    for (const t of info.tape) if (slot - t.slot <= p.flowWindow) net += t.net;
    return net;
  }

  function qualifies(info: MintInfo, state: BotState, slot: number): boolean {
    const age = slot - info.createdSlot;
    if (age < p.minAge || age > p.maxAge) return false;
    if (info.dead || info.devSold) return false;
    if (info.entries >= p.maxEntries) return false;
    if (slot - info.lastExitSlot < p.cooldown && info.entries > 0) return false;
    const curve = state.curves.get(infoMint(info));
    if (!curve || curve.complete) return false;
    if (info.buyers.size < p.minBuyers || info.buys < p.minBuys) return false;
    if (info.buySlots.size < 3) return false;
    if (info.maxSell > sol(0.4)) return false;
    if (info.buySol <= 0n) return false;
    if (Number(info.sellSol) > p.maxSellRatio * Number(info.buySol)) return false;
    if (info.devBuy < sol(p.minDevBuySol) || info.devBuy > sol(p.maxDevBuySol)) return false;
    let biggest = 0n;
    for (const v of info.buyers.values()) if (v > biggest) biggest = v;
    if (Number(biggest) > p.maxBuyerShare * Number(info.buySol)) return false;
    const rq = curve.real_quote_reserves;
    if (rq < sol(p.minRealSol) || rq > sol(p.maxRealSol)) return false;
    const runup = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / info.createPrice - 1;
    if (runup < p.minRunup || runup > p.maxRunup) return false;
    if (flow(info, slot) < sol(p.minFlowSol)) return false;
    if (!info.lastTradeBuy) return false;
    return true;
  }

  const keyOf = new Map<MintInfo, Pubkey>();
  function infoMint(info: MintInfo): Pubkey {
    return keyOf.get(info) as Pubkey;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const info: MintInfo = {
          createdSlot: slot,
          creator: e.creator,
          createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          devBuy: 0n,
          devSold: false,
          buyers: new Map(),
          buySol: 0n,
          sellSol: 0n,
          maxSell: 0n,
          buySlots: new Set(),
          buys: 0,
          tape: [],
          lastTradeSlot: slot,
          lastTradeBuy: false,
          entries: 0,
          lastExitSlot: -1_000_000,
          dead: false,
        };
        mints.set(e.mint, info);
        keyOf.set(info, e.mint);
      } else if (e.event === 'TradeEvent') {
        const info = mints.get(e.mint);
        if (!info) continue;
        const amt = BigInt(e.quote_amount);
        info.lastTradeSlot = slot;
        info.lastTradeBuy = e.is_buy;
        info.tape.push({ slot, net: e.is_buy ? amt : -amt, user: e.user, buy: e.is_buy });
        if (info.tape.length > 400) info.tape.splice(0, info.tape.length - 400);
        if (e.user === info.creator) {
          if (e.is_buy) info.devBuy += amt;
          else info.devSold = true;
        } else if (e.is_buy) {
          info.buyers.set(e.user, (info.buyers.get(e.user) ?? 0n) + amt);
          info.buySol += amt;
          info.buys += 1;
          info.buySlots.add(slot);
        } else {
          info.sellSol += amt;
          if (amt > info.maxSell) info.maxSell = amt;
        }
      } else if (e.event === 'CompleteEvent') {
        const info = mints.get(e.mint);
        if (info) info.dead = true;
      }
    }

    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') {
          const pos = positions.get(f.mint);
          if (pos && !state.positions.has(f.mint)) {
            positions.delete(f.mint);
            if (probeMint === f.mint) probeMint = null;
            const info = mints.get(f.mint);
            if (info && !pos.probe && info.entries > 0) info.entries -= 1;
          }
        }
        continue;
      }
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= SOL / 100n) roundTripMints.add(f.mint);
      if (f.side === 'sell') {
        const held = state.positions.get(f.mint);
        if (!held || held.token_amount === 0n) {
          positions.delete(f.mint);
          const info = mints.get(f.mint);
          if (info) info.lastExitSlot = slot;
          if (probeMint === f.mint) probeMint = null;
        }
      }
    }

    const pendingBuy = (mint: Pubkey): boolean => {
      for (const po of state.pending.values()) if (po.order.side === 'buy' && po.order.mint === mint) return true;
      return false;
    };
    const pendingSell = (mint: Pubkey): boolean => {
      for (const po of state.pending.values()) if (po.order.side === 'sell' && po.order.mint === mint) return true;
      return false;
    };

    for (const [mint, held] of state.positions) {
      if (held.token_amount <= 0n || pendingSell(mint)) continue;
      const pos = positions.get(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = sellValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, held.token_amount);
      const cost = held.cost_lamports;
      let exit = false;
      if (pos?.probe) {
        exit = true;
      } else if (pos) {
        if (value > pos.peakValue) pos.peakValue = value;
        const info = mints.get(mint);
        if (value >= cost + (cost * BigInt(Math.round(p.takeProfit * 1000))) / 1000n) exit = true;
        else if (value <= cost - (cost * BigInt(Math.round(p.stopLoss * 1000))) / 1000n) exit = true;
        else if (
          pos.peakValue >= cost + (cost * BigInt(Math.round(p.trailArm * 1000))) / 1000n &&
          value <= pos.peakValue - (pos.peakValue * BigInt(Math.round(p.trailDrop * 1000))) / 1000n
        )
          exit = true;
        else if (info?.devSold) exit = true;
        else if (slot - pos.entrySlot >= p.maxHold) exit = true;
        else if (info && slot - info.lastTradeSlot >= p.staleSlots) exit = true;
        else if (info && flow(info, slot) < -sol(p.flowExitSol)) exit = true;
      }
      if (exit && orders.length < caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
      }
    }

    let exposure = 0n;
    for (const held of state.positions.values()) exposure += held.cost_lamports;
    let mainOpen = 0;
    for (const pos of positions.values()) if (!pos.probe) mainOpen += 1;
    let free = state.freeCashLamports();

    const tryBuy = (mint: Pubkey, want: bigint, probe: boolean): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions)
        return false;
      const cap = state.maxBuyLamports(mint);
      const amount = want < cap ? want : cap;
      if (amount < SOL / 100n) return false;
      if (free < amount + txFee) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
      free -= amount + txFee;
      if (!positions.has(mint)) positions.set(mint, { entrySlot: slot, peakValue: 0n, probe });
      const info = mints.get(mint);
      if (info && !probe) info.entries += 1;
      return true;
    };

    const candidates: { mint: Pubkey; flow: bigint }[] = [];
    for (const [mint, info] of mints) {
      if (state.positions.has(mint) || pendingBuy(mint) || positions.has(mint)) continue;
      if (qualifies(info, state, slot)) candidates.push({ mint, flow: flow(info, slot) });
    }
    candidates.sort((a, b) => (a.flow === b.flow ? (a.mint < b.mint ? -1 : 1) : a.flow > b.flow ? -1 : 1));
    for (const c of candidates) {
      if (mainOpen >= p.maxMain) break;
      if (exposure + sol(p.stakeSol) > sol(p.maxExposureSol)) break;
      if (tryBuy(c.mint, sol(p.stakeSol), false)) {
        mainOpen += 1;
        exposure += sol(p.stakeSol);
      }
    }

    const elapsed = slot - firstSlot;
    const due = Math.min(p.probeTargetCoins, Math.floor((p.probeTargetCoins * elapsed) / p.probePaceSlots) + 1);
    if (roundTripMints.size < due && probeMint === null) {
      let best: Pubkey | null = null;
      let bestRq = 0n;
      for (const [mint, info] of mints) {
        if (info.dead || roundTripMints.has(mint)) continue;
        if (state.positions.has(mint) || pendingBuy(mint) || positions.has(mint)) continue;
        if (slot - info.lastTradeSlot > 200) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (curve.real_quote_reserves > bestRq && curve.real_quote_reserves >= sol(3)) {
          bestRq = curve.real_quote_reserves;
          best = mint;
        }
      }
      if (best !== null && tryBuy(best, sol(p.probeSol), true)) probeMint = best;
    }

    return orders;
  }

  return { onBatch };
}
