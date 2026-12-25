// Variant A: broad-tape dip/momentum scout-and-ladder bot for the pump.fun
// bonding-curve replay. Deterministic: no clock, no randomness, every decision
// is a pure function of the batches seen so far.
//
// Shape of the strategy:
//   * Watch every mint's rolling tape (8/30/90/120-slot windows). A coin only
//     earns a small "scout" buy when many distinct meaningful buyers have been
//     accumulating into real reserves, flow is net positive on both the 30-
//     and 8-slot windows, nobody dominates the tape, and price is either
//     bouncing out of a 4-23% dip below the 30-slot high or pressing the high
//     with an unusually broad buyer base. Creator dumps, whale sells and
//     deep 120-slot declines veto the entry outright.
//   * Winners get laddered up in stages (cumulative cost targets as a share
//     of a conservative equity base), only while price keeps making progress
//     above the previous buy -- never averaging down, never adding while an
//     order on the mint is in flight, never adding after a profit take.
//   * Exits are layered: emergency dump detection, scout/confirmed stops,
//     peak-return trailing stops, staged take-profits confirmed by fills,
//     plus scout timeout, stale-tape and max-hold clocks.
//   * A guardrail probe lane keeps the distinct-coin count on pace for the
//     20-coin minimum bar with tiny round trips on the most liquid curve,
//     stopping once 24 coins are banked.
//   * Drawdown protection shrinks new scouts past 32% peak-to-trough and
//     halts new entries (and tightens trails) past 42%.
// Cash discipline: buys always leave at least 0.03 SOL free after accounting
// for every pending order and tx fee, so a sell can never bounce for cash.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CASH_RESERVE_LAMPORTS = 30_000_000n; // 0.03 SOL kept free after buys
const QUALIFY_LAMPORTS = 10_000_000n; // 0.01 SOL cumulative buys = qualifying coin
const SELL_FEE_KEEP = 0.9875; // ~1.25% curve fee on the way out

export const PARAMS_A = {
  // entry tape filters
  minAgeSlots: 120,
  reserveMinSol: 8,
  reserveMaxSol: 45,
  buyerWindowSlots: 30,
  meaningfulBuyerSol: 0.02,
  minBuyers: 24,
  momentumBuyers: 36,
  minBuySlots30: 6,
  minSellTrades30: 2,
  net30MinSol: 1,
  net8MinSol: 0.7,
  maxBuyerShare: 0.32,
  maxSlotShare: 0.48,
  recoveryMin: 0.03,
  recoveryMax: 0.35,
  dipMin: 0.04,
  dipMax: 0.23,
  momentumBand: 0.04,
  creatorVetoSlots: 8,
  whaleSellSlots: 12,
  whaleSellMinSol: 1.5,
  whaleSellReserveShare: 0.12,
  decline120Max: 0.42,
  // sizing
  ladderPct: [0.9, 3, 7, 13, 18, 22],
  maxCommittedPct: 56,
  maxMainPositions: 4,
  chunkMaxSol: 0.55,
  minBuySol: 0.025,
  scoutSlippageBps: 1200,
  addSlippageBps: 1100,
  // adds
  addCooldownSlots: 3,
  addGainPct: [4, 12, 25, 45, 70],
  addPriceStepPct: 4,
  addNet8MinSol: 0.6,
  addBuyers8Min: 5,
  addHighBand: 0.12,
  addReserveMaxSol: 62,
  // exits
  scoutStopPct: 11,
  confirmedStopPct: 15,
  scoutTimeoutSlots: 180,
  staleSlots: 100,
  maxHoldSlots: 1500,
  emergencyNetSol: 4,
  emergencyReserveShare: 0.18,
  tpLevelsPct: [85, 110, 150, 200],
  tpFracs: [0.15, 0.2, 0.25, 0.25],
  trailBands: [
    [15, 30],
    [35, 38],
    [75, 45],
    [150, 50],
  ],
  // drawdown protection
  ddSoftPct: 32,
  ddHardPct: 42,
  // guardrail probes
  probeTargetCoins: 24,
  probeAssumedSlots: 54000,
  probePaceBuffer: 1.25,
  probeBuySol: 0.012,
  probeReserveMinSol: 10,
  probeActiveSlots: 30,
};

export type Params = typeof PARAMS_A;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  creatorSell: boolean;
  price: number;
}

interface MintTape {
  mint: string;
  createdSlot: number;
  creator: string;
  trades: TapeTrade[];
  head: number; // trades[head..] are live; compacted occasionally
  lastTradeSlot: number;
  lastPrice: number;
  complete: boolean;
}

interface PositionMeta {
  mint: string;
  probe: boolean;
  buysFilled: number;
  firstBuySlot: number;
  lastBuySlot: number;
  entryPrice: number; // SOL per token of the first fill
  prevBuyPrice: number;
  peakRet: number; // best liquidation return vs remaining cost
  peakPrice: number;
  tpNext: number; // index into tpLevelsPct
  tookProfit: boolean;
}

interface PendingMeta {
  mint: string;
  kind: 'scout' | 'add' | 'probe' | 'sell' | 'tp';
  tpLevel: number;
  quoteLamports: bigint;
}

interface TapeStats {
  buy30: number;
  sell30: number;
  net30: number;
  net8: number;
  buy8: number;
  sellTrades30: number;
  buySlots30: number;
  buyers: number;
  largestBuyerShare: number;
  largestSlotShare: number;
  buyers8: number;
  high30: number;
  low8: number;
  high8: number;
  high120: number;
  creatorSell8: number;
  whaleSell12: number;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// SOL a full sell would roughly realise: curve output for dumping `tokens`
// into the reserves, less the curve fee. Used for returns and equity marks.
function liquidationSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0 || t <= 0) return 0;
  return (vq * t) / (vt + t) * SELL_FEE_KEEP;
}

export function createStrategy(params: Params = PARAMS_A): Bot {
  const p = params;
  const tapes = new Map<string, MintTape>();
  const metas = new Map<string, PositionMeta>();
  const pendingMeta = new Map<string, PendingMeta>();
  const cumBuyLamports = new Map<string, bigint>();
  const qualified = new Set<string>();
  const exited = new Set<string>();
  const attemptCooldownUntil = new Map<string, number>();
  let orderSeq = 0;
  let firstSlot = -1;
  let peakEquitySol = 0;
  let lastSweepSlot = -1;

  function tapeFor(mint: string, slot: number): MintTape {
    let tape = tapes.get(mint);
    if (!tape) {
      tape = {
        mint,
        createdSlot: slot,
        creator: '',
        trades: [],
        head: 0,
        lastTradeSlot: -1,
        lastPrice: 0,
        complete: false,
      };
      tapes.set(mint, tape);
    }
    return tape;
  }

  function ingest(batch: Batch): Set<string> {
    const traded = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const tape = tapeFor(e.mint, e.slot);
        tape.createdSlot = e.slot;
        tape.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const tape = tapeFor(e.mint, e.slot);
        if (!tape.creator) tape.creator = e.creator;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        tape.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          creatorSell: !e.is_buy && e.user === tape.creator,
          price,
        });
        tape.lastTradeSlot = e.slot;
        if (price > 0) tape.lastPrice = price;
        traded.add(e.mint);
        // Drop trades older than the widest window we ever read (120 slots).
        const cutoff = e.slot - 130;
        while (tape.head < tape.trades.length && tape.trades[tape.head].slot <= cutoff) tape.head++;
        if (tape.head > 256 && tape.head * 2 > tape.trades.length) {
          tape.trades = tape.trades.slice(tape.head);
          tape.head = 0;
        }
      } else {
        const tape = tapeFor(e.mint, e.slot);
        tape.complete = true;
      }
    }
    return traded;
  }

  function stats(tape: MintTape, now: number): TapeStats {
    const s: TapeStats = {
      buy30: 0, sell30: 0, net30: 0, net8: 0, buy8: 0, sellTrades30: 0,
      buySlots30: 0, buyers: 0, largestBuyerShare: 0, largestSlotShare: 0,
      buyers8: 0, high30: 0, low8: 0, high8: 0, high120: 0,
      creatorSell8: 0, whaleSell12: 0,
    };
    const buyerTotals = new Map<string, number>();
    const slotBuys = new Map<number, number>();
    const buyers8Set = new Set<string>();
    let buyerWindowBuy = 0;
    for (let i = tape.head; i < tape.trades.length; i++) {
      const t = tape.trades[i];
      const age = now - t.slot;
      if (age > 120) continue;
      if (t.price > s.high120) s.high120 = t.price;
      if (age <= p.buyerWindowSlots && t.buy) {
        buyerTotals.set(t.user, (buyerTotals.get(t.user) ?? 0) + t.sol);
        buyerWindowBuy += t.sol;
      }
      if (age <= 30) {
        if (t.price > s.high30) s.high30 = t.price;
        if (t.buy) {
          s.buy30 += t.sol;
          slotBuys.set(t.slot, (slotBuys.get(t.slot) ?? 0) + t.sol);
        } else {
          s.sell30 += t.sol;
          s.sellTrades30++;
        }
      }
      if (age <= 12 && !t.buy && t.sol > s.whaleSell12) s.whaleSell12 = t.sol;
      if (age <= 8) {
        if (t.price > s.high8) s.high8 = t.price;
        if (s.low8 === 0 || (t.price > 0 && t.price < s.low8)) s.low8 = t.price;
        if (t.buy) {
          s.buy8 += t.sol;
          s.net8 += t.sol;
          if (t.sol >= 0.01) buyers8Set.add(t.user);
        } else {
          s.net8 -= t.sol;
          if (t.creatorSell) s.creatorSell8 += t.sol;
        }
      }
    }
    s.net30 = s.buy30 - s.sell30;
    s.buySlots30 = slotBuys.size;
    s.buyers8 = buyers8Set.size;
    let largestBuyer = 0;
    for (const total of buyerTotals.values()) {
      if (total >= p.meaningfulBuyerSol) s.buyers++;
      if (total > largestBuyer) largestBuyer = total;
    }
    if (buyerWindowBuy > 0) s.largestBuyerShare = largestBuyer / buyerWindowBuy;
    let largestSlot = 0;
    for (const total of slotBuys.values()) if (total > largestSlot) largestSlot = total;
    if (s.buy30 > 0) s.largestSlotShare = largestSlot / s.buy30;
    return s;
  }

  function reconcileFills(batch: Batch): void {
    for (const f of batch.fills) {
      const meta = pendingMeta.get(f.client_id);
      if (!meta) continue;
      pendingMeta.delete(f.client_id);
      if (f.status !== 'filled') {
        // Back off before retrying the same mint: repeated slippage rejects
        // in a fast tape only burn tx fees.
        const backoff = meta.kind === 'scout' || meta.kind === 'probe' ? 25 : 6;
        attemptCooldownUntil.set(f.mint, batch.slot + backoff);
        continue;
      }
      if (f.side === 'buy') {
        const quote = BigInt(f.quote_lamports);
        const tokens = BigInt(f.token_amount);
        const cum = (cumBuyLamports.get(f.mint) ?? 0n) + quote;
        cumBuyLamports.set(f.mint, cum);
        if (cum >= QUALIFY_LAMPORTS) qualified.add(f.mint);
        const fillPrice = tokens > 0n ? Number(quote) / Number(tokens) : 0;
        let pos = metas.get(f.mint);
        if (!pos) {
          pos = {
            mint: f.mint,
            probe: meta.kind === 'probe',
            buysFilled: 0,
            firstBuySlot: f.slot,
            lastBuySlot: f.slot,
            entryPrice: fillPrice,
            prevBuyPrice: fillPrice,
            peakRet: -1,
            peakPrice: 0,
            tpNext: 0,
            tookProfit: false,
          };
          metas.set(f.mint, pos);
        }
        pos.buysFilled++;
        pos.lastBuySlot = f.slot;
        if (fillPrice > 0) pos.prevBuyPrice = fillPrice;
      } else if (meta.kind === 'tp') {
        const pos = metas.get(f.mint);
        if (pos) {
          pos.tpNext = Math.max(pos.tpNext, meta.tpLevel + 1);
          pos.tookProfit = true;
        }
      }
    }
  }

  function reconcilePositions(state: BotState, now: number): void {
    for (const [mint, pos] of metas) {
      if (!state.positions.has(mint)) {
        const stillPending = [...pendingMeta.values()].some((m) => m.mint === mint);
        if (!stillPending) {
          metas.delete(mint);
          if (!pos.probe || qualified.has(mint)) exited.add(mint);
          else exited.add(mint);
        }
      }
    }
    // A held mint with no meta (should not happen) gets a conservative one.
    for (const mint of state.positions.keys()) {
      if (!metas.has(mint)) {
        metas.set(mint, {
          mint, probe: false, buysFilled: 1, firstBuySlot: now, lastBuySlot: now,
          entryPrice: 0, prevBuyPrice: 0, peakRet: -1, peakPrice: 0,
          tpNext: 0, tookProfit: false,
        });
      }
    }
  }

  function sweepTapes(state: BotState, now: number): void {
    if (now - lastSweepSlot < 400) return;
    lastSweepSlot = now;
    for (const [mint, tape] of tapes) {
      if (state.positions.has(mint) || metas.has(mint)) continue;
      if (tape.complete || now - tape.lastTradeSlot > 400) tapes.delete(mint);
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      reconcileFills(batch);
      const traded = ingest(batch);
      reconcilePositions(state, now);
      sweepTapes(state, now);

      const orders: OrderInput[] = [];
      const busy = new Set<string>();
      for (const pending of state.pending.values()) busy.add(pending.order.mint);
      const txFee = state.txFeeLamports();
      // Spendable cash after pending orders, the 0.03 reserve, and one tx fee
      // per order we are about to place. Tracked locally as orders accumulate.
      let spendable = state.freeCashLamports() - CASH_RESERVE_LAMPORTS;
      let pendingBuyLamports = 0n;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy') pendingBuyLamports += BigInt(pending.order.quote_lamports);
      }

      // Conservative equity base: free cash + in-flight buys + positions
      // marked at the lesser of liquidation value and 1.25x cost.
      let baseSol = Number(state.freeCashLamports() + pendingBuyLamports) / LAMPORTS;
      let committedSol = Number(pendingBuyLamports) / LAMPORTS;
      const liqByMint = new Map<string, number>();
      const retByMint = new Map<string, number>();
      for (const [mint, holding] of state.positions) {
        const liq = liquidationSol(state, mint, holding.token_amount);
        const cost = Number(holding.cost_lamports) / LAMPORTS;
        liqByMint.set(mint, liq);
        retByMint.set(mint, cost > 0 ? liq / cost - 1 : 0);
        baseSol += Math.min(liq, 1.25 * cost);
        committedSol += cost;
      }
      if (baseSol <= 0) baseSol = Number(state.cash) / LAMPORTS;

      // Marked equity for drawdown: cash (incl. pending buys) + liquidation.
      let equitySol = Number(state.freeCashLamports() + pendingBuyLamports) / LAMPORTS;
      for (const liq of liqByMint.values()) equitySol += liq;
      if (equitySol > peakEquitySol) peakEquitySol = equitySol;
      const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
      const ddSoft = drawdown * 100 > p.ddSoftPct;
      const ddHard = drawdown * 100 > p.ddHardPct;

      const mainCount = [...metas.values()].filter((m) => !m.probe && state.positions.has(m.mint)).length
        + [...pendingMeta.values()].filter((m) => m.kind === 'scout').length;
      const probeActive = [...metas.values()].some((m) => m.probe && state.positions.has(m.mint))
        || [...pendingMeta.values()].some((m) => m.kind === 'probe');
      const occupied = state.committedPositionCount();

      const push = (order: OrderInput, meta: PendingMeta): boolean => {
        if (orders.length >= 16 || busy.has(order.mint)) return false;
        const id = `e${++orderSeq}`;
        orders.push({ ...order, client_id: id });
        pendingMeta.set(id, meta);
        busy.add(order.mint);
        spendable -= txFee;
        if (order.side === 'buy') spendable -= BigInt(order.quote_lamports as bigint);
        return true;
      };

      const sellAll = (mint: string, slippageBps: number): boolean => {
        const holding = state.positions.get(mint);
        if (!holding || holding.token_amount <= 0n) return false;
        return push(
          { side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: slippageBps },
          { mint, kind: 'sell', tpLevel: -1, quoteLamports: 0n },
        );
      };

      // ---- exits and take-profits on held positions -----------------------
      for (const [mint, holding] of state.positions) {
        if (busy.has(mint) || orders.length >= 16) continue;
        const pos = metas.get(mint);
        if (!pos) continue;
        const curve = state.curves.get(mint);
        if (curve?.complete) continue; // harness closes these itself
        if (pos.probe) {
          sellAll(mint, 5000); // probe round trip: out as soon as filled
          continue;
        }
        const tape = tapes.get(mint);
        const price = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
        const ret = retByMint.get(mint) ?? 0;
        // Mark return values the position at the curve price with no sell
        // impact or exit fee. Stops and trails key off it: liquidation
        // return understates the price move by the full exit cost, which
        // would trip a -15% stop on roughly a -10% price move and shake
        // confirmed winners out of ordinary bonding-curve chop. Take-profit
        // levels stay on liquidation return, the money actually bankable.
        const costSol = Number(holding.cost_lamports) / LAMPORTS;
        const markRet = costSol > 0 && price > 0
          ? (price * Number(holding.token_amount)) / LAMPORTS / costSol - 1
          : ret;
        if (markRet > pos.peakRet) pos.peakRet = markRet;
        if (price > pos.peakPrice) pos.peakPrice = price;
        const reservesSol = curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
        const s = tape ? stats(tape, now) : null;

        // Emergency: heavy net outflow with price already rolling over.
        if (s && s.net8 < -Math.max(p.emergencyNetSol, p.emergencyReserveShare * reservesSol)
          && s.high8 > 0 && price > 0 && price <= 0.95 * s.high8) {
          sellAll(mint, 10000);
          continue;
        }
        // Stops: tight while only a scout, a little more room once confirmed
        // by a ladder add.
        const confirmed = pos.buysFilled >= 2;
        // An unconfirmed scout is stopped on liquidation return: it has
        // proven nothing, so the exit cost counts against it and the leash
        // stays short. Once a ladder add has confirmed the coin, the stop
        // widens and keys off mark return, so ordinary curve chop (which
        // liquidation return exaggerates by the sell impact) cannot shake
        // out a position the tape already validated.
        const stopRet = confirmed ? markRet : ret;
        const stopPct = confirmed ? p.confirmedStopPct : p.scoutStopPct;
        if (stopRet * 100 <= -stopPct) {
          sellAll(mint, 4000);
          continue;
        }
        // Trailing stop: exit when price retraces the band's share from its
        // peak. Bands are wide and widen with the peak mark return because
        // a bonding-curve coin that has already doubled routinely retraces
        // a third or more of its price in one dump and still runs; a tight
        // trail sells the chop, not the top. The staged take-profits above
        // are what bank the move, the trail only ends a broken one.
        if (pos.peakRet * 100 >= p.trailBands[0][0] && pos.peakPrice > 0 && price > 0) {
          let trailPct = p.trailBands[0][1];
          for (const [bandRet, bandTrail] of p.trailBands) {
            if (pos.peakRet * 100 >= bandRet) trailPct = bandTrail;
          }
          if (ddHard) trailPct = Math.max(5, trailPct - 5);
          if (price <= pos.peakPrice * (1 - trailPct / 100)) {
            sellAll(mint, 4000);
            continue;
          }
        }
        // Staged take-profit, one level per fill-confirmed step.
        if (pos.tpNext < p.tpLevelsPct.length && ret * 100 >= p.tpLevelsPct[pos.tpNext]) {
          const frac = p.tpFracs[pos.tpNext];
          const tokens = (holding.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
          if (tokens > 0n && tokens < holding.token_amount) {
            push(
              { side: 'sell', mint, token_amount: tokens, max_slippage_bps: 2000 },
              { mint, kind: 'tp', tpLevel: pos.tpNext, quoteLamports: 0n },
            );
            continue;
          }
        }
        // Clocks: unconfirmed scout timeout, stale tape, max hold.
        if (!confirmed && now - pos.firstBuySlot >= p.scoutTimeoutSlots) {
          sellAll(mint, 4000);
          continue;
        }
        if (tape && tape.lastTradeSlot > 0 && now - tape.lastTradeSlot >= p.staleSlots) {
          sellAll(mint, 4000);
          continue;
        }
        if (now - pos.firstBuySlot >= p.maxHoldSlots) {
          sellAll(mint, 4000);
          continue;
        }
      }

      // ---- ladder adds on confirmed winners -------------------------------
      for (const [mint, holding] of state.positions) {
        if (busy.has(mint) || orders.length >= 16) continue;
        const pos = metas.get(mint);
        if (!pos || pos.probe || pos.tookProfit) continue;
        const stage = pos.buysFilled; // next ladder index
        if (stage < 1 || stage >= p.ladderPct.length) continue;
        if (now - pos.lastBuySlot < p.addCooldownSlots) continue;
        if ((attemptCooldownUntil.get(mint) ?? 0) > now) continue;
        const curve = state.curves.get(mint);
        const tape = tapes.get(mint);
        if (!curve || curve.complete || !tape) continue;
        const reservesSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reservesSol > p.addReserveMaxSol) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        // Stage gain is measured on price versus the initial scout fill, not
        // on liquidation return versus average cost: the ladder is meant to
        // follow a coin that has proven itself by travelling, and average
        // cost chases the price up with every add, which would stall the
        // later stages exactly when the move is strongest.
        const gainPct = pos.entryPrice > 0 && price > 0
          ? (price / pos.entryPrice - 1) * 100
          : (retByMint.get(mint) ?? 0) * 100;
        const gainNeeded = p.addGainPct[Math.min(stage - 1, p.addGainPct.length - 1)];
        if (gainPct < gainNeeded) continue;
        if (pos.prevBuyPrice > 0 && price < pos.prevBuyPrice * (1 + p.addPriceStepPct / 100)) continue;
        const s = stats(tape, now);
        if (s.net8 < p.addNet8MinSol || s.buyers8 < p.addBuyers8Min) continue;
        if (s.high30 > 0 && price < s.high30 * (1 - p.addHighBand)) continue;
        const costSol = Number(holding.cost_lamports) / LAMPORTS;
        const targetSol = (p.ladderPct[stage] / 100) * baseSol;
        const room = Math.min(
          targetSol - costSol,
          Number(state.maxBuyLamports(mint)) / LAMPORTS,
          p.chunkMaxSol,
          (p.maxCommittedPct / 100) * baseSol - committedSol,
          Number(spendable - txFee) / LAMPORTS,
        );
        if (room < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(room * LAMPORTS));
        if (push(
          { side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.addSlippageBps },
          { mint, kind: 'add', tpLevel: -1, quoteLamports: lamports },
        )) {
          committedSol += room;
        }
      }

      // ---- new scouts ------------------------------------------------------
      const maxMains = ddSoft ? Math.min(2, p.maxMainPositions) : p.maxMainPositions;
      if (!ddHard && mainCount < maxMains && occupied + orders.filter((o) => o.side === 'buy').length < 5) {
        interface Candidate { mint: string; score: number; reservesSol: number }
        const candidates: Candidate[] = [];
        for (const mint of traded) {
          if (busy.has(mint) || state.positions.has(mint) || metas.has(mint)) continue;
          if (exited.has(mint) || qualified.has(mint)) continue;
          if ((attemptCooldownUntil.get(mint) ?? 0) > now) continue;
          const curve = state.curves.get(mint);
          const tape = tapes.get(mint);
          if (!curve || !tape || curve.complete) continue;
          if (now - tape.createdSlot < p.minAgeSlots) continue;
          const reservesSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (reservesSol < p.reserveMinSol || reservesSol > p.reserveMaxSol) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (price <= 0) continue;
          const s = stats(tape, now);
          if (s.buyers < p.minBuyers) continue;
          if (s.buySlots30 < p.minBuySlots30) continue;
          if (s.sellTrades30 < p.minSellTrades30) continue;
          if (s.net30 < p.net30MinSol || s.net8 < p.net8MinSol) continue;
          if (s.largestBuyerShare > p.maxBuyerShare) continue;
          if (s.largestSlotShare > p.maxSlotShare) continue;
          if (s.low8 <= 0) continue;
          const recovery = price / s.low8 - 1;
          if (recovery < p.recoveryMin || recovery > p.recoveryMax) continue;
          if (s.high30 <= 0) continue;
          const drawback = 1 - price / s.high30;
          const dip = drawback >= p.dipMin && drawback <= p.dipMax;
          const momentum = drawback <= p.momentumBand && s.buyers >= p.momentumBuyers;
          if (!dip && !momentum) continue;
          // Vetoes: creator dumping (unless clearly absorbed), a whale sell
          // in the last 12 slots, or a deep 120-slot decline.
          if (s.creatorSell8 > 0 && !(s.net8 > 0 && s.buy8 >= 2 * s.creatorSell8)) continue;
          if (s.whaleSell12 > Math.max(p.whaleSellMinSol, p.whaleSellReserveShare * reservesSol)) continue;
          if (s.high120 > 0 && 1 - price / s.high120 > p.decline120Max) continue;
          const score = s.buyers
            + 40 * (s.net30 / reservesSol)
            + 25 * (s.net8 / reservesSol)
            + 10 * recovery
            + (momentum ? 5 : 0);
          candidates.push({ mint, score, reservesSol });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        let mainsNow = mainCount;
        for (const cand of candidates) {
          if (orders.length >= 16 || mainsNow >= maxMains) break;
          if (occupied + orders.filter((o) => o.side === 'buy').length >= 5) break;
          const scoutPct = p.ladderPct[0] * (ddSoft ? 0.5 : 1);
          const room = Math.min(
            (scoutPct / 100) * baseSol,
            Number(state.maxBuyLamports(cand.mint)) / LAMPORTS,
            p.chunkMaxSol,
            (p.maxCommittedPct / 100) * baseSol - committedSol,
            Number(spendable - txFee) / LAMPORTS,
          );
          if (room < p.minBuySol) continue;
          const lamports = BigInt(Math.floor(room * LAMPORTS));
          if (push(
            { side: 'buy', mint: cand.mint, quote_lamports: lamports, max_slippage_bps: p.scoutSlippageBps },
            { mint: cand.mint, kind: 'scout', tpLevel: -1, quoteLamports: lamports },
          )) {
            committedSol += room;
            mainsNow++;
          }
        }
      }

      // ---- guardrail probe --------------------------------------------------
      const elapsed = now - firstSlot;
      const paceNeeded = p.probeTargetCoins * p.probePaceBuffer * (elapsed / p.probeAssumedSlots);
      const behindPace = qualified.size < Math.min(p.probeTargetCoins, paceNeeded);
      const totalOccupied = occupied + orders.filter((o) => o.side === 'buy').length;
      if (!probeActive && qualified.size < p.probeTargetCoins && behindPace
        && totalOccupied < 5 && orders.length < 16) {
        let bestMint = '';
        let bestReserves = 0;
        for (const tape of tapes.values()) {
          const mint = tape.mint;
          if (busy.has(mint) || tape.complete) continue;
          if (state.positions.has(mint) || metas.has(mint)) continue;
          if (qualified.has(mint) || exited.has(mint)) continue;
          if (now - tape.lastTradeSlot > p.probeActiveSlots) continue;
          if ((attemptCooldownUntil.get(mint) ?? 0) > now) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const reservesSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (reservesSol < p.probeReserveMinSol) continue;
          if (reservesSol > bestReserves || (reservesSol === bestReserves && mint < bestMint)) {
            bestReserves = reservesSol;
            bestMint = mint;
          }
        }
        if (bestMint) {
          const lamports = BigInt(Math.round(p.probeBuySol * LAMPORTS));
          const cap = state.maxBuyLamports(bestMint);
          if (lamports <= cap && spendable - txFee >= lamports) {
            push(
              { side: 'buy', mint: bestMint, quote_lamports: lamports, max_slippage_bps: 2000 },
              { mint: bestMint, kind: 'probe', tpLevel: -1, quoteLamports: lamports },
            );
          }
        }
      }

      return orders;
    },
  };
}
