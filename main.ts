/**
 * makefun-crowd-dip-ladder | Variant A
 * Confirm dips and breakouts with independent buyers. Scale only after
 * profitable fills and keep one slot available for small qualifying trips.
 * Revision A2 — wait for mature crowds, allow winners more room before
 * trimming, and preserve the original scout and confirmed loss limits.
 */
import { runBot } from './vendor/makefun-bot.ts'
import { createStrategy, PARAMS_A } from './strategy.ts'

await runBot(createStrategy(PARAMS_A))
