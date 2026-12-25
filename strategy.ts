import { BPS, LAMPORTS_PER_SOL, type Bot, type BotState, type Fill, type Holding,
  type Mark, type OrderInput, type TradeEventRecord } from './vendor/makefun-bot.ts'

// SOL for monetary thresholds, fractions for returns, weights and drawdowns.
// Each add pairs a minimum initial-entry return with a cumulative cost limit.
export const PARAMS_A = {
  fast: 8, medium: 30, slow: 120, meaningfulSol: 0.02,
  minAge: 120, minReserve: 8, maxReserve: 45,
  buyers: 24, momentumBuyers: 36, buySlots: 6, sells: 2,
  net: 1, fastNet: 0.7, buyerShare: 0.32, slotShare: 0.48,
  minRecovery: 0.03, maxRecovery: 0.35, minDip: 0.04, maxDip: 0.23,
  dumpSlots: 12, dumpSol: 1.5, dumpShare: 0.12, maxDecline: 0.42,

  scout: 0.009, markCap: 1.25, exposure: 0.56, mainSlots: 4,
  chunk: 0.55, minBuy: 0.025, cashReserve: 0.03,
  adds: [[0.04, 0.03], [0.12, 0.07], [0.25, 0.13], [0.45, 0.18], [0.70, 0.22]] as Steps,
  addDelay: 3, priceStep: 0.04, addNet: 0.6, addBuyers: 5,
  addDip: 0.12, addReserve: 62, scoutSlip: 1200, addSlip: 1100, sellSlip: 10000,

  scoutStop: 0.11, stop: 0.15, scoutLife: 180, stale: 100, maxLife: 1500,
  outflowSol: 4, outflowShare: 0.18,
  profits: [[0.85, 0.15], [1.10, 0.20], [1.50, 0.25], [2, 0.25]] as Steps,
  trails: [[0.15, 0.22], [0.35, 0.29], [0.75, 0.36], [1.50, 0.40]] as Steps,
  reduceAt: 0.32, reducedSize: 0.5, reducedSlots: 2, haltAt: 0.42, tighten: 0.05,

  qualifyingSol: 0.01, goal: 24, buffer: 1.25, windowSlots: 54000,
  probe: 0.012, probeReserve: 10,
}
type Steps = readonly (readonly [threshold: number, fraction: number])[]
export type Params = typeof PARAMS_A

const sol = (n: number) => BigInt(Math.round(n * Number(LAMPORTS_PER_SOL)))
const share = (amount: bigint, fraction: number) =>
  amount * BigInt(Math.round(fraction * 1e9)) / 1_000_000_000n
const min = (...values: bigint[]) => values.reduce((a, b) => a < b ? a : b)
const fee = (q: bigint, bps: bigint) => (q * bps + BPS - 1n) / BPS

type Print = { slot: number, price: number, amount: number, user: string, insider: boolean, buy: boolean }
type Tape = {
  founders: Set<string>, trades: Print[], last: number, reserve: number,
  protocol: bigint, creator: bigint, quoteOffset: bigint
}
function record(t: Tape, e: TradeEventRecord, p: Params) {
  t.last = e.slot
  t.reserve = Number(e.real_quote_reserves) / 1e9
  t.protocol = BigInt(e.fee_basis_points)
  t.creator = BigInt(e.creator_fee_basis_points)
  while (t.trades.length && t.trades[0].slot <= e.slot - p.slow) t.trades.shift()
  t.trades.push({
    slot: e.slot, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
    amount: Number(e.quote_amount), user: e.user, buy: e.is_buy,
    insider: t.founders.has(e.user) || e.user === e.creator,
  })
}

// Scan backwards so only subsequent, outside buys can absorb founder sales.
// Amounts accumulate as integer lamports until the SOL comparisons.
function windowStats(t: Tape, slot: number, width: number, p: Params) {
  let buy = 0, sell = 0, sells = 0, buyers = 0, buySlots = 0
  let high = 0, low = Infinity, opening = 0, peakBuyer = 0, peakSlot = 0
  let buySlot = -1, inSlot = 0, outside = 0, unabsorbed = false, dump = 0
  const wallets = new Map<string, number>()
  for (let i = t.trades.length - 1; i >= 0; --i) {
    const e = t.trades[i]
    if (e.slot <= slot - width) break
    opening = t.trades[i - 1]?.price ?? e.price
    high = Math.max(high, e.price)
    low = Math.min(low, e.price)
    if (e.buy) {
      buy += e.amount
      if (!e.insider) outside += e.amount
      if (buySlot !== e.slot) {
        buySlot = e.slot
        inSlot = 0
        buySlots++
      }
      inSlot += e.amount
      peakSlot = Math.max(peakSlot, inSlot)
      const prev = wallets.get(e.user) ?? 0
      const total = prev + e.amount
      wallets.set(e.user, total)
      if (prev < p.meaningfulSol * 1e9 && total >= p.meaningfulSol * 1e9) buyers++
      peakBuyer = Math.max(peakBuyer, total)
    } else {
      sell += e.amount
      sells++
      if (e.slot > slot - p.dumpSlots) dump = Math.max(dump, e.amount)
      if (e.insider) {
        outside -= e.amount
        if (outside < 0) unabsorbed = true
      }
    }
  }
  return { buy: buy / 1e9, sell: sell / 1e9, net: (buy - sell) / 1e9, buyers, buySlots,
    sells, high, low, opening, unabsorbed, dump: dump / 1e9,
    buyerShare: peakBuyer / (buy || 1), slotShare: peakSlot / (buy || 1) }
}

function entry(t: Tape, slot: number, p: Params) {
  if (t.reserve < p.minReserve || t.reserve > p.maxReserve) return false
  const fast = windowStats(t, slot, p.fast, p)
  if (fast.net < p.fastNet || fast.unabsorbed) return false
  const price = t.trades.at(-1)!.price
  const recovery = price / fast.low - 1
  if (recovery < p.minRecovery || recovery > p.maxRecovery) return false
  const w = windowStats(t, slot, p.medium, p)
  if (w.buyers < p.buyers || w.buySlots < p.buySlots || w.sells < p.sells ||
      w.net < p.net || w.buyerShare > p.buyerShare || w.slotShare > p.slotShare ||
      w.dump > Math.max(p.dumpSol, p.dumpShare * t.reserve)) return false
  const dip = 1 - price / w.high
  if (dip > p.maxDip || (dip < p.minDip && w.buyers < p.momentumBuyers)) return false
  return price >= (1 - p.maxDecline) * windowStats(t, slot, p.slow, p).high
}

type Trip = {
  probe: boolean, opened: number, lastBuy: number, initial: number, previous: number,
  bought: bigint, tokens: bigint, peak: number, taken: number, due: number, exiting: boolean
}

// Batch marks include our own curve impact even when the SDK's latest event
// for the same slot describes only the public curve.
function value(mark: Mark, holding: Holding, t: Tape, state: BotState) {
  const tokens = holding.token_amount
  const raw = tokens * BigInt(mark.virtual_quote_reserves) / (BigInt(mark.virtual_token_reserves) + tokens)
  const q = min(raw, BigInt(mark.real_quote_reserves))
  const defaults = state.hello.fees
  const protocol = t.protocol || BigInt(defaults.protocol_bps_fallback)
  const creator = t.protocol ? t.creator : BigInt(defaults.creator_bps_fallback)
  const net = q - fee(q, protocol) - fee(q, creator) - state.txFeeLamports()
  return net > 0n ? net : 0n
}

function manage(t: Tape, trip: Trip, holding: Holding, liquidation: bigint,
                slot: number, tight: boolean, pending: boolean, p: Params) {
  const price = t.trades.at(-1)!.price
  const age = slot - trip.opened
  const scout = trip.opened === trip.lastBuy
  const ratio = Number(liquidation) / Number(holding.token_amount) / trip.initial
  const costRatio = Number(liquidation) / Number(holding.cost_lamports)
  trip.peak = Math.max(trip.peak, ratio)
  if (pending) return {}
  const fast = windowStats(t, slot, p.fast, p)
  let trail = Infinity
  for (const [gain, width] of p.trails) if (trip.peak >= 1 + gain) trail = width
  if (tight) trail -= p.tighten
  const shock = -fast.net > Math.max(p.outflowSol, t.reserve * p.outflowShare) &&
    (price < fast.opening || costRatio < 1)
  if (trip.probe || costRatio <= 1 - (scout ? p.scoutStop : p.stop) ||
      (scout && age >= p.scoutLife) || slot - t.last >= p.stale || age >= p.maxLife ||
      shock || ratio <= trip.peak * (1 - trail)) trip.exiting = true
  if (trip.exiting) return { sell: holding.token_amount }

  // Commit the stages only once the sell fills. On failure retry the same
  // outstanding stages, including any newly crossed levels, in one order.
  while (trip.due < p.profits.length && ratio >= 1 + p.profits[trip.due][0]) trip.due++
  if (trip.due > trip.taken) {
    let left = holding.token_amount
    for (let i = trip.taken; i < trip.due; ++i) left -= share(left, p.profits[i][1])
    return { sell: holding.token_amount - left }
  }
  if (tight || trip.taken || slot - trip.lastBuy < p.addDelay || costRatio <= 1 ||
      price < trip.previous * (1 + p.priceStep) || fast.net < p.addNet ||
      fast.buyers < p.addBuyers || t.reserve > p.addReserve ||
      price < (1 - p.addDip) * windowStats(t, slot, p.medium, p).high) return {}
  let target = 0
  for (const [gain, weight] of p.adds) if (ratio >= 1 + gain) target = weight
  return { target }
}

function horizon(state: BotState, fallback: number) {
  type Range = { start_slot?: number, end_slot?: number, window_slots?: number }
  for (const src of [state.hello, state.hello.universe]) {
    const info = src as Range & { window?: Range }
    const w = info.window ?? info
    const length = w.window_slots ?? ((w.end_slot ?? 0) - (w.start_slot ?? Infinity) + 1)
    if (Number.isSafeInteger(length) && length > 0) return length
  }
  return fallback
}

export function createStrategy(p: Params = PARAMS_A): Bot {
  const tapes = new Map<string, Tape>()
  const recent = new Set<string>()
  const trips = new Map<string, Trip>()
  const qualified = new Set<string>()
  let probing: string | undefined
  let peak = 0n, start = -1, duration = p.windowSlots

  function resolve(f: Fill) {
    const mint = f.mint
    if (f.status !== 'filled') {
      if (f.side === 'buy' && probing === mint) probing = undefined
      return
    }
    const amount = BigInt(f.token_amount)
    const prev = trips.get(mint)
    // Flat mints stop receiving marks. Retain the signed curve flow so a
    // profitable prior trip cannot inflate the cap on a subsequent entry.
    const tape = tapes.get(mint)
    if (tape) {
      const q = BigInt(f.quote_lamports)
      tape.quoteOffset += (f.side === 'buy' ? q : -q) - BigInt(f.fee_lamports)
    }
    if (f.side === 'buy') {
      const paid = BigInt(f.quote_lamports)
      const price = Number(paid) / Number(amount)
      const trip = prev ?? {
        probe: mint === probing, opened: f.slot, initial: price, lastBuy: f.slot,
        previous: price, bought: 0n, tokens: 0n, peak: 0, taken: 0, due: 0, exiting: false,
      }
      trip.previous = price
      trip.lastBuy = f.slot
      trip.bought += paid
      trip.tokens += amount
      trips.set(mint, trip)
    } else if (prev) {
      prev.tokens -= amount
      prev.taken = prev.due
      if (prev.tokens === 0n) {
        if (prev.bought >= sol(p.qualifyingSol)) qualified.add(mint)
        if (prev.probe) probing = undefined
        trips.delete(mint)
      }
    }
  }

  return {
    onHello(state) {
      peak = state.cash
      duration = horizon(state, p.windowSlots)
    },
    onBatch(state, batch) {
      const { slot } = batch
      if (start < 0) start = slot
      for (const f of batch.fills) resolve(f)
      const touched = new Set<string>()
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapes.set(e.mint, { founders: new Set([e.user, e.creator]), trades: [],
            last: -1, reserve: 0, protocol: 0n, creator: 0n, quoteOffset: 0n })
        } else if (e.event === 'TradeEvent') {
          record(tapes.get(e.mint)!, e, p)
          recent.add(e.mint)
          touched.add(e.mint)
        } else {
          recent.delete(e.mint)
          touched.delete(e.mint)
          tapes.delete(e.mint)
        }
      }
      for (const mint of recent) {
        const t = tapes.get(mint)!
        if (slot - t.last >= p.slow && !trips.has(mint)) {
          recent.delete(mint)
          t.trades.length = 0
        }
      }

      const marks = new Map(batch.marks.map(m => [m.mint, m]))
      let equity = state.cash, base = state.cash, committed = 0n
      const values = new Map<string, bigint>()
      for (const [mint, holding] of state.positions) {
        const net = value(marks.get(mint)!, holding, tapes.get(mint)!, state)
        equity += net
        base += min(net, share(holding.cost_lamports, p.markCap))
        committed += holding.cost_lamports
        values.set(mint, net)
      }
      if (equity > peak) peak = equity
      const dd = Number(peak - equity) / Number(peak)
      const reduced = dd > p.reduceAt, tight = dd > p.haltAt
      const busy = new Set<string>()
      for (const { order } of state.pending.values()) {
        busy.add(order.mint)
        if (order.side === 'buy') committed += BigInt(order.quote_lamports)
      }
      const orders: OrderInput[] = []
      const caps = state.hello.caps
      const tx = state.txFeeLamports()
      let free = state.freeCashLamports()
      let count = state.committedPositionCount()
      let mains = count - Number(probing !== undefined)
      const adds = new Map<string, bigint>()

      // Give exits priority, without spending their expected proceeds.
      for (const [mint, holding] of state.positions) {
        const trip = trips.get(mint)!
        const net = values.get(mint)!
        const action = manage(tapes.get(mint)!, trip, holding, net, slot, tight, busy.has(mint), p)
        if (action.sell && free >= tx && orders.length < caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: action.sell, max_slippage_bps: p.sellSlip })
          free -= tx
          busy.add(mint)
        } else if (action.target) adds.set(mint, share(base, action.target) - holding.cost_lamports)
      }
      if (tight) return orders

      function buy(mint: string, need: bigint, kind: 'add' | 'main' | 'probe') {
        if (busy.has(mint) || orders.length >= caps.max_orders_per_batch ||
            (kind !== 'add' && count >= caps.max_open_positions)) return
        const mark = marks.get(mint)
        const offset = tapes.get(mint)!.quoteOffset
        const reserve = mark ? BigInt(mark.real_quote_reserves)
          : state.curves.get(mint)!.real_quote_reserves + min(offset, 0n)
        const cap = mark || offset < 0n
          ? reserve * BigInt(caps.max_order_bps_of_real_reserve) / BPS
          : state.maxBuyLamports(mint)
        const size = min(need, cap, sol(p.chunk), share(base, p.exposure) - committed,
          free - tx - sol(p.cashReserve))
        if (size < (kind === 'probe' ? sol(p.probe) : sol(p.minBuy))) return
        orders.push({ side: 'buy', mint, quote_lamports: size,
          max_slippage_bps: kind === 'add' ? p.addSlip : p.scoutSlip })
        busy.add(mint)
        free -= size + tx
        committed += size
        if (kind !== 'add') count++
        if (kind === 'main') mains++
        if (kind === 'probe') probing = mint
      }
      for (const [mint, need] of adds) buy(mint, need, 'add')
      const limit = Math.min(caps.max_open_positions - 1, reduced ? p.reducedSlots : p.mainSlots)
      for (const mint of touched) {
        if (mains >= limit) break
        const created = state.curves.get(mint)?.created_slot
        if (created == null || slot - created < p.minAge || trips.has(mint) || busy.has(mint)) continue
        if (entry(tapes.get(mint)!, slot, p)) {
          buy(mint, share(base, p.scout * (reduced ? p.reducedSize : 1)), 'main')
        }
      }
      const pace = Math.min(p.goal, p.goal * p.buffer * (slot - start) / duration)
      if (!probing && qualified.size < pace && !reduced &&
          equity - sol(p.probe) - 2n * tx > share(peak, 1 - p.reduceAt)) {
        let candidate: string | undefined, best = -1
        for (const mint of recent) {
          const t = tapes.get(mint)!
          if (t.reserve < p.probeReserve || t.reserve <= best || slot - t.last >= p.medium ||
              busy.has(mint) || qualified.has(mint) || trips.has(mint)) continue
          candidate = mint
          best = t.reserve
        }
        if (candidate) buy(candidate, sol(p.probe), 'probe')
      }
      return orders
    },
  }
}
