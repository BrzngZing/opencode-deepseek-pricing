import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"

// gui/pricing.ts is CommonJS so the OpenCode Desktop Psychoscript loader (require/module.exports)
// can load it directly; Node 24 strips its TypeScript-flavoured syntax.
const require = createRequire(import.meta.url)
const {
  PRICING_ROWS,
  HOLIDAYS,
  findPriceRow,
  freeReferenceRow,
  isPeakAt,
  nextFlipAt,
  marketStateAt,
  formatCountdown,
  formatCny,
  formatTokens,
  formatInt,
  formatHitRate,
  cacheHitStats,
  normalizeTokens,
  normalizeMessage,
  resolvePricing,
  analyzeNormalized,
  aggregateMessages,
  projectGroupFor,
  freeModelsFromCatalog,
} = require("../gui/pricing.ts")

/** Build a UTC timestamp for a Beijing wall-clock time (UTC+8). */
function bj(y, m, d, hh, mm, ss = 0) {
  return Date.UTC(y, m - 1, d, hh - 8, mm, ss)
}

const SAMPLE_FLASH_TOKENS = {
  input: 205,
  output: 207,
  reasoning: 67,
  cache: { read: 74240, write: 0 },
}

test("official price rows and aliases", () => {
  assert.equal(PRICING_ROWS.length, 2)
  const flash = findPriceRow("deepseek-flash")
  assert.ok(flash)
  assert.equal(flash.label, "DeepSeek-V4.1-Flash")
  assert.deepEqual(flash.offPeak, { cacheHit: 0.02, cacheMiss: 1, output: 4 })
  assert.deepEqual(flash.peak, { cacheHit: 0.04, cacheMiss: 2, output: 8 })
  for (const alias of [
    "deepseek-flash",
    "deepseek-v4.1-flash",
    "deepseek-v4-flash",
    "deepseek-v4-flash-vision-exp",
    "deepseek-v4.1-flash-vision-exp",
    "DeepSeek-Flash",
  ]) {
    assert.equal(findPriceRow(alias)?.id, "deepseek-flash", alias)
  }

  const pro = findPriceRow("deepseek-v4-pro")
  assert.ok(pro)
  assert.equal(pro.label, "DeepSeek-V4-Pro")
  assert.deepEqual(pro.offPeak, { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 })
  assert.deepEqual(pro.peak, { cacheHit: 0.3, cacheMiss: 9, output: 27 })
  for (const alias of ["deepseek-v4-pro", "deepseek-v4.1-pro", "deepseek-pro"]) {
    assert.equal(findPriceRow(alias)?.id, "deepseek-v4-pro", alias)
  }

  assert.equal(findPriceRow("deepseek-v4.1-flash-free"), null)
  assert.equal(findPriceRow("big-pickle"), null)
  assert.equal(findPriceRow("some-other-model"), null)

  // Free models keep ¥0 pricing but can map to an official row for reference only.
  assert.equal(freeReferenceRow("deepseek-v4.1-flash-free")?.id, "deepseek-flash")
  assert.equal(freeReferenceRow("deepseek-v4-pro-free")?.id, "deepseek-v4-pro")
  assert.equal(freeReferenceRow("big-pickle"), null)
  assert.equal(freeReferenceRow("deepseek-flash"), null)
})

test("built-in holiday table covers 2026 and 2027 official dates", () => {
  assert.equal(HOLIDAYS.get("2026-01-01"), "元旦")
  assert.equal(HOLIDAYS.get("2026-02-22"), "春节")
  assert.equal(HOLIDAYS.get("2026-02-23"), "春节")
  assert.equal(HOLIDAYS.get("2026-02-24"), undefined)
  assert.equal(HOLIDAYS.get("2026-10-07"), "国庆节")
  assert.equal(HOLIDAYS.get("2027-02-05"), "春节")
  assert.equal(HOLIDAYS.get("2027-02-13"), "春节")
  assert.equal(HOLIDAYS.get("2027-06-09"), "端午节")
  assert.equal(HOLIDAYS.get("2027-10-07"), "国庆节")
  assert.equal(HOLIDAYS.get("2028-01-01"), undefined)
})

test("peak windows follow Beijing weekday rules", () => {
  // 2026-12-21 is a Monday.
  assert.equal(isPeakAt(bj(2026, 12, 21, 8, 59, 59)), false)
  assert.equal(isPeakAt(bj(2026, 12, 21, 9, 0, 0)), true)
  assert.equal(isPeakAt(bj(2026, 12, 21, 11, 59, 59)), true)
  assert.equal(isPeakAt(bj(2026, 12, 21, 12, 0, 0)), false)
  assert.equal(isPeakAt(bj(2026, 12, 21, 13, 59, 59)), false)
  assert.equal(isPeakAt(bj(2026, 12, 21, 14, 0, 0)), true)
  assert.equal(isPeakAt(bj(2026, 12, 21, 17, 59, 59)), true)
  assert.equal(isPeakAt(bj(2026, 12, 21, 18, 0, 0)), false)
  assert.equal(isPeakAt(bj(2026, 12, 22, 2, 0, 0)), false)

  // Weekend is off-peak all day.
  assert.equal(isPeakAt(bj(2026, 12, 19, 10, 0, 0)), false) // Saturday
  assert.equal(isPeakAt(bj(2026, 12, 20, 10, 0, 0)), false) // Sunday
  // Make-up working weekend days still follow weekend off-peak pricing.
  assert.equal(isPeakAt(bj(2026, 2, 14, 10, 0, 0)), false)
  assert.equal(isPeakAt(bj(2026, 2, 28, 10, 0, 0)), false)
})

test("statutory holidays are off-peak all day for 2026 and 2027", () => {
  assert.equal(isPeakAt(bj(2026, 2, 23, 10, 0, 0)), false) // Spring Festival, Monday
  assert.equal(marketStateAt(bj(2026, 2, 23, 10, 0, 0)).holidayName, "春节")
  assert.equal(isPeakAt(bj(2026, 2, 24, 10, 0, 0)), true)

  assert.equal(isPeakAt(bj(2026, 10, 7, 10, 0, 0)), false)
  assert.equal(isPeakAt(bj(2026, 10, 8, 10, 0, 0)), true)

  assert.equal(isPeakAt(bj(2027, 2, 5, 10, 0, 0)), false)
  assert.equal(isPeakAt(bj(2027, 2, 14, 10, 0, 0)), false)
  assert.equal(isPeakAt(bj(2027, 2, 15, 10, 0, 0)), true)
  assert.equal(isPeakAt(bj(2027, 6, 9, 10, 0, 0)), false)
  assert.equal(isPeakAt(bj(2027, 6, 10, 10, 0, 0)), true)
  assert.equal(isPeakAt(bj(2027, 10, 8, 10, 0, 0)), true)
})

test("nextFlipAt finds the exact next peak/off-peak boundary", () => {
  assert.equal(nextFlipAt(bj(2026, 12, 21, 8, 30, 0)), bj(2026, 12, 21, 9, 0, 0))
  assert.equal(nextFlipAt(bj(2026, 12, 21, 10, 0, 0)), bj(2026, 12, 21, 12, 0, 0))
  assert.equal(nextFlipAt(bj(2026, 12, 21, 12, 30, 0)), bj(2026, 12, 21, 14, 0, 0))
  assert.equal(nextFlipAt(bj(2026, 12, 21, 17, 30, 0)), bj(2026, 12, 21, 18, 0, 0))
  assert.equal(nextFlipAt(bj(2026, 12, 21, 18, 30, 0)), bj(2026, 12, 22, 9, 0, 0))

  // Friday evening -> Monday morning.
  assert.equal(nextFlipAt(bj(2026, 12, 18, 18, 30, 0)), bj(2026, 12, 21, 9, 0, 0))

  // National Day 2026: Sep 30 evening -> Oct 8 morning.
  assert.equal(nextFlipAt(bj(2026, 9, 30, 18, 30, 0)), bj(2026, 10, 8, 9, 0, 0))

  // Spring Festival 2026: Feb 13 evening -> Feb 24 morning.
  assert.equal(nextFlipAt(bj(2026, 2, 13, 18, 30, 0)), bj(2026, 2, 24, 9, 0, 0))

  // Spring Festival 2027: Feb 4 evening -> Feb 15 morning.
  assert.equal(nextFlipAt(bj(2027, 2, 4, 18, 30, 0)), bj(2027, 2, 15, 9, 0, 0))
})

test("marketStateAt reports reason, next period and countdown", () => {
  const peakState = marketStateAt(bj(2026, 12, 21, 10, 0, 0))
  assert.equal(peakState.peak, true)
  assert.equal(peakState.label, "峰时")
  assert.equal(peakState.reason, "peak")
  assert.equal(peakState.nextLabel, "谷时")
  assert.equal(peakState.countdownMs, 2 * 3600 * 1000)

  const lunch = marketStateAt(bj(2026, 12, 21, 12, 30, 0))
  assert.equal(lunch.peak, false)
  assert.equal(lunch.label, "谷时")
  assert.equal(lunch.reason, "lunch")
  assert.equal(lunch.nextLabel, "峰时")
  assert.equal(lunch.countdownMs, 90 * 60 * 1000)

  const weekend = marketStateAt(bj(2026, 12, 19, 10, 0, 0))
  assert.equal(weekend.peak, false)
  assert.equal(weekend.reason, "weekend")
  assert.equal(weekend.nextLabel, "峰时")

  const holiday = marketStateAt(bj(2026, 2, 23, 10, 0, 0))
  assert.equal(holiday.peak, false)
  assert.equal(holiday.reason, "holiday")
  assert.equal(holiday.holidayName, "春节")
  assert.equal(holiday.nextLabel, "峰时")
})

test("countdown formatting", () => {
  assert.equal(formatCountdown(2 * 3600e3 + 13 * 60e3 + 45e3), "02:13:45")
  assert.equal(formatCountdown(26 * 3600e3 + 2 * 60e3 + 3e3), "1天 02:02:03")
  assert.equal(formatCountdown(0), "00:00:00")
  assert.equal(formatCountdown(500), "00:00:01")
  assert.equal(formatCountdown(null), "—")
})

test("CNY formatting keeps small amounts meaningful", () => {
  assert.equal(formatCny(0), "¥0.00")
  assert.equal(formatCny(37.271777), "¥37.27")
  assert.equal(formatCny(0.0027858), "¥0.002786")
  assert.equal(formatCny(0.0027858, 7), "¥0.0027858")
  assert.equal(formatCny(48.148761, 4), "¥48.1488")
  assert.equal(formatCny(null), "—")
})

test("token, integer and hit-rate formatting", () => {
  assert.equal(formatInt(794627708), "794,627,708")
  assert.equal(formatTokens(794627708), "794.6M")
  assert.equal(formatTokens(8349278), "8.35M")
  assert.equal(formatTokens(119375), "119.4K")
  assert.equal(formatTokens(999), "999")
  assert.equal(formatHitRate(null), "—")
  assert.equal(formatHitRate(0), "0%")
  assert.equal(formatHitRate(0.99), "99.0%")
  assert.equal(formatHitRate(1), "100%")
  assert.equal(formatHitRate(0.99999), "99.999%")
  assert.equal(formatHitRate(0.99999999), "99.9999%")
  assert.equal(formatHitRate(0.000001), "0.0001%")
})

test("cache hit rate uses prompt tokens as denominator and never fake 100%", () => {
  const empty = cacheHitStats({ input: 0, cache: { read: 0, write: 0 } })
  assert.equal(empty.rate, null)
  assert.equal(empty.text, "—")

  const sample = cacheHitStats(SAMPLE_FLASH_TOKENS)
  assert.equal(sample.promptTokens, 205 + 74240)
  assert.equal(sample.hitTokens, 74240)
  assert.equal(sample.missTokens, 205)
  assert.ok(sample.rate > 0.997 && sample.rate < 0.998)
  assert.equal(sample.text, "99.7%")

  // cache.write is part of prompt, not a hit.
  const withWrite = cacheHitStats({ input: 100, output: 10, cache: { read: 850, write: 50 } })
  assert.equal(withWrite.promptTokens, 1000)
  assert.equal(withWrite.rate, 0.85)
  assert.equal(withWrite.text, "85.0%")

  // Partial read cannot display 100%.
  const partial = cacheHitStats({ input: 1, cache: { read: 999999, write: 0 } })
  assert.ok(partial.rate < 1)
  assert.notEqual(partial.text, "100%")
  assert.ok(partial.text.endsWith("%"))
  assert.ok(Number(partial.text.slice(0, -1)) < 100)
})

test("token normalization tolerates API shape and snake/camel fields", () => {
  assert.deepEqual(normalizeTokens({ input: 10, cache: { read: 20, write: 3 }, output: 4, reasoning: 5 }), {
    input: 10,
    cacheRead: 20,
    cacheWrite: 3,
    output: 4,
    reasoning: 5,
  })
  assert.deepEqual(normalizeTokens({ input: -1, cacheRead: 7, cacheWrite: 2, output: "8", reasoning: null }), {
    input: 0,
    cacheRead: 7,
    cacheWrite: 2,
    output: 8,
    reasoning: 0,
  })
})

test("model classification: official DeepSeek, free, and unpriced", () => {
  assert.equal(resolvePricing("deepseek", "deepseek-flash").kind, "priced")
  assert.equal(resolvePricing("openrouter", "deepseek-v4-flash").kind, "priced")
  assert.equal(resolvePricing("opencode", "deepseek-v4.1-flash-free").kind, "free")
  assert.equal(resolvePricing("opencode", "big-pickle").kind, "free")
  assert.equal(resolvePricing("anthropic", "claude-sonnet-4").kind, "unpriced")

  const freeSet = freeModelsFromCatalog([
    { providerId: "acme", modelId: "trial-x", free: true },
    { providerId: "acme", modelId: "paid-y", free: false },
  ])
  assert.ok(freeSet.has("acme/trial-x"))
  assert.ok(!freeSet.has("acme/paid-y"))
  assert.equal(resolvePricing("acme", "trial-x", freeSet).kind, "free")
  assert.equal(resolvePricing("acme", "paid-y", freeSet).kind, "unpriced")
})

test("official sample cost: peak is exactly double off-peak, reasoning counted once", () => {
  const offMsg = normalizeMessage({
    id: "m_off",
    type: "assistant",
    time: { created: bj(2026, 12, 19, 10, 0, 0), completed: bj(2026, 12, 19, 10, 0, 5) },
    model: { providerID: "deepseek", id: "deepseek-flash" },
    tokens: SAMPLE_FLASH_TOKENS,
    cost: 0.00041787,
  })
  const off = analyzeNormalized(offMsg)
  assert.equal(off.kind, "priced")
  assert.equal(off.isPeak, false)
  assert.ok(Math.abs(off.cny - 0.0027858) < 1e-12)
  assert.ok(Math.abs(off.baselineCny - 0.0027858) < 1e-12)
  assert.equal(off.peakPremiumCny, 0)

  const peakMsg = normalizeMessage({
    id: "m_peak",
    type: "assistant",
    time: { created: bj(2026, 12, 21, 10, 0, 0), completed: bj(2026, 12, 21, 10, 0, 5) },
    model: { providerID: "deepseek", id: "deepseek-flash" },
    tokens: SAMPLE_FLASH_TOKENS,
  })
  const peak = analyzeNormalized(peakMsg)
  assert.equal(peak.isPeak, true)
  assert.ok(Math.abs(peak.cny - 0.0055716) < 1e-12)
  assert.ok(Math.abs(peak.baselineCny - 0.0027858) < 1e-12)
  assert.ok(Math.abs(peak.peakPremiumCny - 0.0027858) < 1e-12)
})

test("cost formula: cache.write is charged at miss price, output includes reasoning", () => {
  const tokens = { input: 100, cache: { read: 850, write: 50 }, output: 10, reasoning: 5 }
  const off = analyzeNormalized(
    normalizeMessage({
      type: "assistant",
      time: { completed: bj(2026, 12, 19, 10, 0, 0) },
      model: { providerID: "deepseek", id: "deepseek-flash" },
      tokens,
    }),
  )
  // (100+50)*1 + 850*0.02 + (10+5)*4 = 227 -> /1e6
  assert.ok(Math.abs(off.cny - 0.000227) < 1e-12)
  assert.equal(off.isPeak, false)

  const peak = analyzeNormalized(
    normalizeMessage({
      type: "assistant",
      time: { completed: bj(2026, 12, 21, 10, 0, 0) },
      model: { providerID: "deepseek", id: "deepseek-flash" },
      tokens,
    }),
  )
  assert.ok(Math.abs(peak.cny - 0.000454) < 1e-12)
})

test("pro pricing applies to both peak and off-peak", () => {
  const tokens = { input: 1000, cache: { read: 100000, write: 0 }, output: 1000, reasoning: 500 }
  const off = analyzeNormalized(
    normalizeMessage({
      type: "assistant",
      time: { completed: bj(2026, 12, 19, 10, 0, 0) },
      model: { providerID: "deepseek", id: "deepseek-v4-pro" },
      tokens,
    }),
  )
  // 1000*4.5 + 100000*0.15 + 1500*13.5 = 4500 + 15000 + 20250 = 39750 /1e6
  assert.ok(Math.abs(off.cny - 0.03975) < 1e-12)
  const peak = analyzeNormalized(
    normalizeMessage({
      type: "assistant",
      time: { completed: bj(2026, 12, 21, 10, 0, 0) },
      model: { providerID: "deepseek", id: "deepseek-v4-pro" },
      tokens,
    }),
  )
  assert.ok(Math.abs(peak.cny - 0.0795) < 1e-12)
})

test("normalizeMessage reads completed ?? created and ignores non-assistant", () => {
  const created = bj(2026, 12, 19, 10, 0, 0)
  const completed = bj(2026, 12, 21, 10, 0, 0)
  const msg = normalizeMessage(
    {
      id: "m1",
      type: "assistant",
      time: { created, completed },
      model: { providerID: "deepseek", id: "deepseek-flash" },
      tokens: SAMPLE_FLASH_TOKENS,
    },
    { sessionId: "ses_1", sessionTitle: "Demo", directory: "C:\\proj" },
  )
  assert.equal(msg.timestamp, completed)
  assert.equal(msg.sessionId, "ses_1")
  assert.equal(msg.sessionTitle, "Demo")
  assert.equal(msg.directory, "C:\\proj")
  assert.equal(normalizeMessage({ type: "user", text: "hi" }), null)
  assert.equal(normalizeMessage(null), null)
})

test("aggregateMessages combines priced, free and unpriced messages and splits peak/off-peak", () => {
  const flashTokens = SAMPLE_FLASH_TOKENS
  const messages = [
    normalizeMessage(
      {
        id: "off",
        type: "assistant",
        time: { completed: bj(2026, 12, 19, 10, 0, 0) },
        model: { providerID: "deepseek", id: "deepseek-flash" },
        tokens: flashTokens,
        cost: 0.00041787,
      },
      { sessionId: "s1", sessionTitle: "Session 1", directory: "C:\\proj" },
    ),
    normalizeMessage(
      {
        id: "peak",
        type: "assistant",
        time: { completed: bj(2026, 12, 21, 10, 0, 0) },
        model: { providerID: "deepseek", id: "deepseek-v4-flash" },
        tokens: flashTokens,
      },
      { sessionId: "s1", sessionTitle: "Session 1", directory: "C:\\proj" },
    ),
    normalizeMessage(
      {
        id: "free1",
        type: "assistant",
        time: { completed: bj(2026, 12, 21, 10, 0, 0) },
        model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
        tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 900, write: 0 } },
        cost: 0,
      },
      { sessionId: "s2", sessionTitle: "Session 2", directory: "C:\\other" },
    ),
    normalizeMessage(
      {
        id: "free2",
        type: "assistant",
        time: { completed: bj(2026, 12, 19, 10, 0, 0) },
        model: { providerID: "opencode", id: "big-pickle" },
        tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 20, write: 0 } },
        cost: 0,
      },
      { sessionId: "s2", sessionTitle: "Session 2", directory: "C:\\other" },
    ),
    normalizeMessage(
      {
        id: "unpriced",
        type: "assistant",
        time: { completed: bj(2026, 12, 21, 10, 0, 0) },
        model: { providerID: "anthropic", id: "claude-sonnet-4" },
        tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0.5,
      },
      { sessionId: "s3", sessionTitle: "Session 3", directory: "C:\\other" },
    ),
  ]

  const agg = aggregateMessages(messages)
  const o = agg.overall
  assert.equal(agg.analyzed.length, 5)
  assert.equal(agg.invalid, 0)
  assert.equal(o.messages, 5)

  assert.equal(o.tokens.input, 205 + 205 + 100 + 10 + 100)
  assert.equal(o.tokens.cacheRead, 74240 + 74240 + 900 + 20)
  assert.equal(o.tokens.cacheWrite, 0)
  assert.equal(o.tokens.output, 207 + 207 + 10 + 2 + 10)
  assert.equal(o.tokens.reasoning, 67 + 67 + 5 + 0 + 0)
  assert.equal(o.outputTotal, o.tokens.output + o.tokens.reasoning)
  assert.equal(o.totalTokens, o.tokens.input + o.tokens.cacheRead + o.tokens.cacheWrite + o.outputTotal)

  assert.equal(o.priced.messages, 2)
  assert.equal(o.priced.peakMessages, 1)
  assert.equal(o.priced.offPeakMessages, 1)
  assert.equal(o.free.messages, 2)
  assert.equal(o.unpriced.messages, 1)
  assert.equal(o.free.cny, 0)

  const offCost = 0.0027858
  const peakCost = 0.0055716
  assert.ok(Math.abs(o.priced.offPeakCny - offCost) < 1e-12)
  assert.ok(Math.abs(o.priced.peakCny - peakCost) < 1e-12)
  assert.ok(Math.abs(o.priced.cny - (offCost + peakCost)) < 1e-12)
  assert.ok(Math.abs(o.priced.baselineCny - 2 * offCost) < 1e-12)
  assert.ok(Math.abs(o.priced.peakPremiumCny - offCost) < 1e-12)
  assert.ok(Math.abs(o.cny - (offCost + peakCost)) < 1e-12)

  // Priced hit rate uses only official DeepSeek paid messages.
  assert.equal(o.priced.hit.promptTokens, 205 + 74240 + 205 + 74240)
  assert.equal(o.priced.hit.rate, 74240 / (74240 + 205))
  assert.equal(o.priced.hit.text, "99.7%")

  // Overall hit rate includes free and unpriced tokens.
  assert.equal(o.hit.promptTokens, o.tokens.input + o.tokens.cacheRead + o.tokens.cacheWrite)
  assert.notEqual(o.hit.rate, o.priced.hit.rate)

  // Groupings.
  assert.equal(agg.byModel.length, 4)
  const flashGroup = agg.byModel.find((m) => m.modelID === "deepseek-flash")
  assert.ok(flashGroup)
  assert.equal(flashGroup.messages, 2)
  assert.ok(Math.abs(flashGroup.priced.cny - (offCost + peakCost)) < 1e-12)
  const freeGroup = agg.byModel.find((m) => m.modelID === "deepseek-v4.1-flash-free")
  assert.equal(freeGroup.kind, "free")
  assert.equal(freeGroup.priced.cny, 0)
  assert.equal(freeGroup.priced.messages, 0)
  const unpricedGroup = agg.byModel.find((m) => m.modelID === "claude-sonnet-4")
  assert.equal(unpricedGroup.kind, "unpriced")
  assert.equal(unpricedGroup.messages, 1)
  assert.equal(unpricedGroup.priced.messages, 0)

  // Free usage quota is kept out of the paid total; free DeepSeek aliases get a
  // clearly separated official-price reference value (peak-aware), others none.
  assert.equal(o.free.messages, 2)
  assert.equal(o.free.cny, 0)
  assert.equal(o.free.referenceMessages, 1)
  // free1: (100*1 + 900*0.02 + 15*4) / 1e6 * 2 (peak) = 0.000356; free2 has no reference row.
  assert.ok(Math.abs(o.free.referenceCny - 0.000356) < 1e-12)
  assert.ok(Math.abs(o.priced.cny - (offCost + peakCost)) < 1e-12)
  const freeFlashGroup = agg.byModel.find((m) => m.modelID === "deepseek-v4.1-flash-free")
  assert.equal(freeFlashGroup.free.referenceMessages, 1)
  assert.ok(Math.abs(freeFlashGroup.free.referenceCny - 0.000356) < 1e-12)
  const bigPickle = agg.byModel.find((m) => m.modelID === "big-pickle")
  assert.equal(bigPickle.free.messages, 1)
  assert.equal(bigPickle.free.referenceMessages, 0)
  assert.equal(bigPickle.free.referenceCny, 0)

  assert.equal(agg.bySession.length, 3)
  assert.equal(agg.byProject.length, 2)

  const proj = projectGroupFor(agg, "c:\\proj\\")
  assert.ok(proj)
  assert.equal(proj.messages, 2)
  assert.ok(Math.abs(proj.priced.cny - (offCost + peakCost)) < 1e-12)
  const other = projectGroupFor(agg, "C:\\other")
  assert.ok(other)
  assert.equal(other.messages, 3)
  assert.equal(other.priced.messages, 0)
  assert.equal(other.hit.promptTokens, 100 + 900 + 10 + 20 + 100)
})

test("empty aggregation and zero-token messages", () => {
  const empty = aggregateMessages([], {})
  assert.equal(empty.overall.messages, 0)
  assert.equal(empty.overall.totalTokens, 0)
  assert.equal(empty.overall.hit.rate, null)
  assert.equal(empty.overall.hit.text, "—")
  assert.equal(empty.overall.cny, 0)
  assert.deepEqual(empty.byModel, [])
  assert.deepEqual(empty.bySession, [])
  assert.deepEqual(empty.byProject, [])

  const zero = aggregateMessages([
    normalizeMessage({
      type: "assistant",
      time: { completed: bj(2026, 12, 19, 10, 0, 0) },
      model: { providerID: "deepseek", id: "deepseek-flash" },
      tokens: {},
    }),
  ])
  assert.equal(zero.overall.overall, undefined)
  assert.equal(zero.overall.hit.rate, null)
  assert.equal(zero.overall.hit.text, "—")
  assert.equal(zero.overall.cny, 0)
  assert.equal(zero.overall.messages, 1)
})
