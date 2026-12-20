/**
 * Pure pricing, peak/off-peak, cache-hit and aggregation helpers.
 *
 * Currency: Chinese yuan (CNY), based on DeepSeek's official price list.
 * No USD price and no exchange-rate conversion is used anywhere in this file.
 */

const HOUR_MS = 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
const BEIJING_OFFSET_MS = 8 * HOUR_MS

/** DeepSeek official CNY prices, yuan per 1,000,000 tokens. */
const PRICING_ROWS = [
  {
    id: "deepseek-flash",
    label: "DeepSeek-V4.1-Flash",
    aliases: [
      "deepseek-flash",
      "deepseek-v4.1-flash",
      "deepseek-v4-flash",
      "deepseek-v4-flash-vision-exp",
      "deepseek-v4.1-flash-vision-exp",
    ],
    offPeak: { cacheHit: 0.02, cacheMiss: 1, output: 4 },
    peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 },
  },
  {
    id: "deepseek-v4-pro",
    label: "DeepSeek-V4-Pro",
    aliases: [
      "deepseek-v4-pro",
      "deepseek-v4.1-pro",
      "deepseek-pro",
    ],
    offPeak: { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 },
    peak: { cacheHit: 0.3, cacheMiss: 9, output: 27 },
  },
]

const PRICING_BY_ALIAS = new Map()
for (const row of PRICING_ROWS) {
  for (const alias of row.aliases) PRICING_BY_ALIAS.set(alias.toLowerCase(), row)
  PRICING_BY_ALIAS.set(row.id.toLowerCase(), row)
}

/** Find an official DeepSeek price row by model id (case-insensitive). */
function findPriceRow(modelID) {
  if (modelID == null) return null
  return PRICING_BY_ALIAS.get(String(modelID).trim().toLowerCase()) || null
}

/** Return the unit prices for a row at the requested period. */
function priceAt(row, isPeak) {
  return isPeak ? row.peak : row.offPeak
}

/**
 * For a free model such as `deepseek-v4.1-flash-free`, find the official
 * DeepSeek price row it is equivalent to. Used only for a clearly labelled
 * reference value; free calls are still billed at ¥0.00.
 */
function freeReferenceRow(modelID) {
  const id = String(modelID ?? "").trim().toLowerCase()
  if (!id || !id.endsWith("-free")) return null
  return findPriceRow(id.slice(0, -5))
}

/** Off-peak list-price cost of a token bucket under one official price row. */
function offPeakCostCny(tokens, prices) {
  return (
    ((tokens.input + tokens.cacheWrite) * prices.cacheMiss +
      tokens.cacheRead * prices.cacheHit +
      (tokens.output + tokens.reasoning) * prices.output) /
    1e6
  )
}

/**
 * Chinese statutory holidays built into the plugin.
 * Sources:
 * - 2026: https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
 * - 2027: https://www.gov.cn/zhengce/content/202611/content_7085101.htm
 * 2028 and later are not bundled; those dates are treated as ordinary weekdays.
 */
const HOLIDAY_RANGES = [
  // 2026 (33 days)
  { name: "元旦", start: "2026-01-01", end: "2026-01-03" },
  { name: "春节", start: "2026-02-15", end: "2026-02-23" },
  { name: "清明节", start: "2026-04-04", end: "2026-04-06" },
  { name: "劳动节", start: "2026-05-01", end: "2026-05-05" },
  { name: "端午节", start: "2026-06-19", end: "2026-06-21" },
  { name: "中秋节", start: "2026-09-25", end: "2026-09-27" },
  { name: "国庆节", start: "2026-10-01", end: "2026-10-07" },

  // 2027 (29 days)
  { name: "元旦", start: "2027-01-01", end: "2027-01-03" },
  { name: "春节", start: "2027-02-05", end: "2027-02-13" },
  { name: "清明节", start: "2027-04-03", end: "2027-04-05" },
  { name: "劳动节", start: "2027-05-01", end: "2027-05-05" },
  { name: "端午节", start: "2027-06-09", end: "2027-06-09" },
  { name: "中秋节", start: "2027-09-15", end: "2027-09-15" },
  { name: "国庆节", start: "2027-10-01", end: "2027-10-07" },
]

function parseDateKeyUTC(key) {
  const [y, m, d] = key.split("-").map(Number)
  return Date.UTC(y, m - 1, d)
}

function toDateKeyUTC(ms) {
  const d = new Date(ms)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, "0")
  const day = String(d.getUTCDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

/** Map of YYYY-MM-DD -> holiday name. */
const HOLIDAYS = (() => {
  const map = new Map()
  for (const range of HOLIDAY_RANGES) {
    const start = parseDateKeyUTC(range.start)
    const end = parseDateKeyUTC(range.end)
    for (let t = start; t <= end; t += 24 * HOUR_MS) {
      map.set(toDateKeyUTC(t), range.name)
    }
  }
  return map
})()

const WEEKDAY_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]

/** Beijing calendar parts for a UTC timestamp (fixed UTC+8, no DST). */
function beijingParts(ts) {
  const d = new Date(Number(ts) + BEIJING_OFFSET_MS)
  const year = d.getUTCFullYear()
  const month = d.getUTCMonth() + 1
  const day = d.getUTCDate()
  const hour = d.getUTCHours()
  const minute = d.getUTCMinutes()
  const second = d.getUTCSeconds()
  const weekday = d.getUTCDay()
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday,
    weekdayName: WEEKDAY_NAMES[weekday],
    dateKey: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    minutesOfDay: hour * 60 + minute,
    secondOfDay: hour * 3600 + minute * 60 + second,
  }
}

/** Names of the holiday covering a timestamp, or null. */
function holidayNameAt(ts) {
  const p = beijingParts(ts)
  return HOLIDAYS.get(p.dateKey) || null
}

/** "off" day info: weekend and/or statutory holiday. */
function offDayInfoAt(ts) {
  const p = beijingParts(ts)
  const holidayName = HOLIDAYS.get(p.dateKey) || null
  return {
    isWeekend: p.weekday === 0 || p.weekday === 6,
    isHoliday: Boolean(holidayName),
    holidayName,
  }
}

/** True when the Beijing time is a weekday peak window (or a working weekend? no). */
function isPeakAt(ts) {
  const p = beijingParts(ts)
  if (p.weekday === 0 || p.weekday === 6) return false
  if (HOLIDAYS.has(p.dateKey)) return false
  return (
    (p.hour >= 9 && p.hour < 12) ||
    (p.hour >= 14 && p.hour < 18)
  )
}

/**
 * The next minute boundary at which peak/off-peak flips.
 * Peak windows start/end on exact minutes, so scanning minute boundaries is exact.
 */
function nextFlipAt(ts) {
  const now = Number(ts)
  if (!Number.isFinite(now)) return null
  const current = isPeakAt(now)
  let cursor = Math.floor(now / MINUTE_MS) * MINUTE_MS + MINUTE_MS
  // A flip always happens within a few days (longest holiday + weekend is < 15 days).
  const limit = 45 * 24 * 60
  for (let i = 0; i < limit; i++, cursor += MINUTE_MS) {
    if (isPeakAt(cursor) !== current) return cursor
  }
  return null
}

/** Human readable market state at a timestamp, including countdown and next flip. */
function marketStateAt(ts) {
  const now = Number(ts)
  const parts = beijingParts(now)
  const offDay = offDayInfoAt(now)
  const peak = isPeakAt(now)
  const flipAt = nextFlipAt(now)
  const flipPeak = flipAt == null ? null : isPeakAt(flipAt)

  let reason
  let reasonText
  if (offDay.isHoliday) {
    reason = "holiday"
    reasonText = `法定节假日 · ${offDay.holidayName}`
  } else if (offDay.isWeekend) {
    reason = "weekend"
    reasonText = `周末（${parts.weekdayName}）`
  } else if (peak) {
    reason = "peak"
    reasonText = "工作日峰时（09:00–12:00 / 14:00–18:00）"
  } else if (parts.minutesOfDay >= 12 * 60 && parts.minutesOfDay < 14 * 60) {
    reason = "lunch"
    reasonText = "工作日午间休市（12:00–14:00）"
  } else if (parts.minutesOfDay < 9 * 60) {
    reason = "before-hours"
    reasonText = "工作日 09:00 前"
  } else {
    reason = "after-hours"
    reasonText = "工作日夜间（18:00–次日 09:00）"
  }

  return {
    ts: now,
    parts,
    peak,
    period: peak ? "peak" : "off",
    label: peak ? "峰时" : "谷时",
    shortLabel: peak ? "峰" : "谷",
    reason,
    reasonText,
    holidayName: offDay.holidayName,
    isWeekend: offDay.isWeekend,
    isHoliday: offDay.isHoliday,
    nextFlipAt: flipAt,
    nextIsPeak: flipPeak,
    nextLabel: flipPeak == null ? null : flipPeak ? "峰时" : "谷时",
    nextShortLabel: flipPeak == null ? null : flipPeak ? "峰" : "谷",
    countdownMs: flipAt == null ? null : Math.max(0, flipAt - now),
  }
}

/** Format a duration in ms as HH:MM:SS, or "N天 HH:MM:SS" past 24 hours. */
function formatCountdown(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return "—"
  const totalSec = Math.max(0, Math.ceil(Number(ms) / 1000))
  const days = Math.floor(totalSec / 86400)
  const hours = Math.floor((totalSec % 86400) / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60
  const hh = String(hours).padStart(2, "0")
  const mm = String(minutes).padStart(2, "0")
  const ss = String(seconds).padStart(2, "0")
  return days > 0 ? `${days}天 ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`
}

/** YYYY-MM-DD HH:mm in Beijing time. */
function formatBeijingDateTime(ts) {
  if (ts == null || !Number.isFinite(Number(ts))) return "—"
  const p = beijingParts(ts)
  return `${p.dateKey} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`
}

/** YYYY-MM-DD HH:mm:ss in Beijing time. */
function formatBeijingDateTimeSeconds(ts) {
  if (ts == null || !Number.isFinite(Number(ts))) return "—"
  const p = beijingParts(ts)
  return `${formatBeijingDateTime(ts)}:${String(p.second).padStart(2, "0")}`
}

/** YYYY-MM-DD HH:mm:ss 周X in Beijing time. */
function formatBeijingFull(ts) {
  if (ts == null || !Number.isFinite(Number(ts))) return "—"
  const p = beijingParts(ts)
  return `${formatBeijingDateTimeSeconds(ts)} ${p.weekdayName}`
}

/** Format CNY. Without `digits`, uses adaptive precision; with `digits`, fixed decimals. */
function formatCny(value, digits) {
  if (value == null || !Number.isFinite(Number(value))) return "—"
  const v = Number(value)
  const sign = v < 0 ? "-" : ""
  const abs = Math.abs(v)
  if (digits != null) return `${sign}¥${abs.toFixed(Math.max(0, Math.min(10, digits)))}`
  if (v === 0) return "¥0.00"
  if (abs >= 1) return `${sign}¥${abs.toFixed(2)}`
  if (abs >= 0.01) return `${sign}¥${abs.toFixed(4)}`
  if (abs >= 0.000001) return `${sign}¥${abs.toFixed(6)}`
  return `${sign}¥${abs.toFixed(8)}`
}

/** Compact token count: 8.35M, 794.6M, 119.4K, etc. */
function formatTokens(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—"
  const n = Number(value)
  const sign = n < 0 ? "-" : ""
  const abs = Math.abs(n)
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(abs >= 1e10 ? 1 : 2)}B`
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(abs >= 1e8 ? 1 : 2)}M`
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`
  return `${sign}${Math.round(abs)}`
}

/** Exact integer with thousands separators. */
function formatInt(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—"
  const n = Math.round(Number(value))
  const sign = n < 0 ? "-" : ""
  return sign + String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

/**
 * Format a cache hit rate. Partial hits are never rounded to a false 100%.
 * 100% is shown only for an exact 1.
 */
function formatHitRate(rate) {
  if (rate == null || !Number.isFinite(Number(rate))) return "—"
  const r = Number(rate)
  if (r >= 1) return "100%"
  if (r <= 0) return "0%"
  const pct = r * 100
  if (r < 0.000001) return "<0.0001%"
  for (let digits = 1; digits <= 4; digits++) {
    const s = pct.toFixed(digits)
    const parsed = Number(s)
    if (parsed > 0 && parsed < 100) return `${s}%`
  }
  return "99.9999%"
}

function toNonNegativeNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function finiteOrNull(value) {
  return value != null && Number.isFinite(Number(value)) ? Number(value) : null
}

/** Normalize OpenCode token fields into five mutually exclusive raw buckets. */
function normalizeTokens(tokens) {
  const src = tokens || {}
  const cache = src.cache || {}
  const cacheRead = src.cacheRead != null ? src.cacheRead : cache.read
  const cacheWrite = src.cacheWrite != null ? src.cacheWrite : cache.write
  return {
    input: toNonNegativeNumber(src.input),
    cacheRead: toNonNegativeNumber(cacheRead),
    cacheWrite: toNonNegativeNumber(cacheWrite),
    output: toNonNegativeNumber(src.output),
    reasoning: toNonNegativeNumber(src.reasoning),
  }
}

function emptyTokens() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }
}

/** Add raw token buckets in place. */
function addTokens(target, source) {
  target.input += source.input
  target.cacheRead += source.cacheRead
  target.cacheWrite += source.cacheWrite
  target.output += source.output
  target.reasoning += source.reasoning
  return target
}

/** Derived token metrics and cache hit stats for a token bucket. */
function tokenMetrics(tokens) {
  const t = normalizeTokens(tokens)
  const outputTotal = t.output + t.reasoning
  const promptTokens = t.input + t.cacheRead + t.cacheWrite
  const totalTokens = promptTokens + outputTotal
  const hit = cacheHitStats(t)
  return {
    tokens: t,
    outputTotal,
    promptTokens,
    totalTokens,
    hit,
  }
}

/** Cache hit stats: hits / (uncached input + cache read + cache write). */
function cacheHitStats(tokens) {
  const t = normalizeTokens(tokens)
  const promptTokens = t.input + t.cacheRead + t.cacheWrite
  if (promptTokens <= 0) {
    return {
      rate: null,
      text: "—",
      hitTokens: t.cacheRead,
      missTokens: t.input + t.cacheWrite,
      promptTokens: 0,
    }
  }
  const rate = Math.max(0, Math.min(1, t.cacheRead / promptTokens))
  return {
    rate,
    text: formatHitRate(rate),
    hitTokens: t.cacheRead,
    missTokens: t.input + t.cacheWrite,
    promptTokens,
  }
}

/** Build a lowercase Set of "provider/model" keys from Models.List() or similar. */
function normalizeFreeSet(freeModels) {
  const set = new Set()
  if (!freeModels) return set
  if (freeModels instanceof Set || Array.isArray(freeModels)) {
    for (const item of freeModels) {
      if (typeof item === "string") {
        set.add(item.toLowerCase())
      } else if (item && typeof item === "object") {
        const provider = item.providerId ?? item.providerID ?? item.provider
        const model = item.modelId ?? item.modelID ?? item.id ?? item.model
        if (provider && model) set.add(`${provider}/${model}`.toLowerCase())
        else if (model) set.add(String(model).toLowerCase())
      } else if (item && item.free === true) {
        const provider = item.providerId ?? item.providerID
        const model = item.modelId ?? item.modelID
        if (provider && model) set.add(`${provider}/${model}`.toLowerCase())
      }
    }
  }
  return set
}

/** True for free models: explicit catalog free flag, "-free" suffix, or big-pickle. */
function isFreeModel(providerID, modelID, freeModels) {
  const id = String(modelID ?? "").trim().toLowerCase()
  if (!id) return false
  if (/-free$/.test(id) || id === "big-pickle") return true
  if (!freeModels) return false
  const key = `${String(providerID ?? "")}/${id}`.toLowerCase()
  const set = freeModels instanceof Set ? freeModels : normalizeFreeSet(freeModels)
  return set.has(key) || set.has(id)
}

/** Classify a model as priced (official DeepSeek CNY), free, or unpriced. */
function resolvePricing(providerID, modelID, freeModels) {
  const row = findPriceRow(modelID)
  if (row) {
    return {
      kind: "priced",
      row,
      rowId: row.id,
      rowLabel: row.label,
      // Merge all aliases of the same official DeepSeek model into one row.
      modelKey: `deepseek:${row.id}`,
    }
  }
  if (isFreeModel(providerID, modelID, freeModels)) {
    return {
      kind: "free",
      row: null,
      rowId: null,
      rowLabel: "免费模型",
      modelKey: `${String(providerID ?? "")}/${String(modelID ?? "")}`.toLowerCase(),
    }
  }
  return {
    kind: "unpriced",
    row: null,
    rowId: null,
    rowLabel: "未计价模型",
    modelKey: `${String(providerID ?? "")}/${String(modelID ?? "")}`.toLowerCase(),
  }
}

/** Normalize an assistant message returned by OpenCode into a small record. */
function normalizeMessage(raw, meta = {}) {
  if (!raw || typeof raw !== "object") return null
  if (raw.type && raw.type !== "assistant") return null
  if (raw.__normalized) return raw
  const model = raw.model || {}
  const time = raw.time || {}
  const timestamp =
    finiteOrNull(time.completed) ??
    finiteOrNull(time.created) ??
    finiteOrNull(time.updated)
  return {
    __normalized: true,
    id: raw.id ?? null,
    timestamp,
    providerID: String(model.providerID ?? raw.providerID ?? ""),
    modelID: String(model.id ?? raw.modelID ?? ""),
    tokens: normalizeTokens(raw.tokens),
    nativeCost: finiteOrNull(raw.cost),
    sessionId: meta.sessionId ?? raw.sessionId ?? null,
    sessionTitle: meta.sessionTitle ?? raw.sessionTitle ?? null,
    directory: meta.directory ?? raw.directory ?? null,
    parentID: meta.parentID ?? raw.parentID ?? null,
  }
}

/** Price one normalized message. */
function analyzeNormalized(record, options = {}) {
  const n = record && record.__normalized ? record : normalizeMessage(record)
  if (!n) return null
  const freeSet =
    options.freeSet instanceof Set ? options.freeSet : normalizeFreeSet(options.freeModels)
  const pricing = resolvePricing(n.providerID, n.modelID, freeSet)
  const tokens = normalizeTokens(n.tokens)
  const effectiveTs =
    n.timestamp ?? (Number.isFinite(Number(options.now)) ? Number(options.now) : null)

  let isPeak = null
  let cny = null
  let baselineCny = null
  let peakPremiumCny = null
  let referenceCny = null

  if (pricing.kind === "priced") {
    isPeak = effectiveTs == null ? false : isPeakAt(effectiveTs)
    const offPeakCny = offPeakCostCny(tokens, pricing.row.offPeak)
    baselineCny = offPeakCny
    cny = isPeak ? offPeakCny * 2 : offPeakCny
    peakPremiumCny = cny - baselineCny
  } else if (pricing.kind === "free") {
    isPeak = false
    cny = 0
    baselineCny = 0
    peakPremiumCny = 0
    const referenceRow = freeReferenceRow(n.modelID)
    if (referenceRow) {
      const offPeakReference = offPeakCostCny(tokens, referenceRow.offPeak)
      const referencePeak = effectiveTs == null ? false : isPeakAt(effectiveTs)
      // Reference only: shows what the free call would have cost at the
      // official list price; never added to the paid total.
      referenceCny = referencePeak ? offPeakReference * 2 : offPeakReference
    }
  }

  return {
    ...n,
    tokens,
    kind: pricing.kind,
    rowId: pricing.rowId,
    rowLabel: pricing.rowLabel,
    modelKey: pricing.modelKey,
    isPeak,
    cny,
    baselineCny,
    peakPremiumCny,
    referenceCny,
  }
}

function blankBucketAccumulator() {
  return {
    messages: 0,
    tokens: emptyTokens(),
    priced: {
      messages: 0,
      tokens: emptyTokens(),
      peakMessages: 0,
      offPeakMessages: 0,
      cny: 0,
      baselineCny: 0,
      offPeakCny: 0,
      peakCny: 0,
      peakPremiumCny: 0,
    },
    free: { messages: 0, tokens: emptyTokens(), referenceCny: 0, referenceMessages: 0 },
    unpriced: { messages: 0, tokens: emptyTokens() },
  }
}

function accumulate(bucket, a) {
  bucket.messages++
  addTokens(bucket.tokens, a.tokens)
  if (a.kind === "priced") {
    const p = bucket.priced
    p.messages++
    addTokens(p.tokens, a.tokens)
    p.cny += a.cny
    p.baselineCny += a.baselineCny
    p.peakPremiumCny += a.peakPremiumCny
    if (a.isPeak) {
      p.peakMessages++
      p.peakCny += a.cny
    } else {
      p.offPeakMessages++
      p.offPeakCny += a.cny
    }
  } else if (a.kind === "free") {
    bucket.free.messages++
    addTokens(bucket.free.tokens, a.tokens)
    if (a.referenceCny != null) {
      bucket.free.referenceCny += a.referenceCny
      bucket.free.referenceMessages++
    }
  } else {
    bucket.unpriced.messages++
    addTokens(bucket.unpriced.tokens, a.tokens)
  }
}

function finalizeBucket(acc) {
  const m = tokenMetrics(acc.tokens)
  const mp = tokenMetrics(acc.priced.tokens)
  const mf = tokenMetrics(acc.free.tokens)
  const mu = tokenMetrics(acc.unpriced.tokens)
  return {
    messages: acc.messages,
    tokens: m.tokens,
    outputTotal: m.outputTotal,
    promptTokens: m.promptTokens,
    totalTokens: m.totalTokens,
    hit: m.hit,
    cny: acc.priced.cny,
    priced: {
      messages: acc.priced.messages,
      tokens: mp.tokens,
      outputTotal: mp.outputTotal,
      promptTokens: mp.promptTokens,
      totalTokens: mp.totalTokens,
      hit: mp.hit,
      peakMessages: acc.priced.peakMessages,
      offPeakMessages: acc.priced.offPeakMessages,
      cny: acc.priced.cny,
      baselineCny: acc.priced.baselineCny,
      offPeakCny: acc.priced.offPeakCny,
      peakCny: acc.priced.peakCny,
      peakPremiumCny: acc.priced.peakPremiumCny,
    },
    free: {
      messages: acc.free.messages,
      tokens: mf.tokens,
      outputTotal: mf.outputTotal,
      promptTokens: mf.promptTokens,
      totalTokens: mf.totalTokens,
      hit: mf.hit,
      cny: 0,
      referenceCny: acc.free.referenceCny,
      referenceMessages: acc.free.referenceMessages,
    },
    unpriced: {
      messages: acc.unpriced.messages,
      tokens: mu.tokens,
      outputTotal: mu.outputTotal,
      promptTokens: mu.promptTokens,
      totalTokens: mu.totalTokens,
      hit: mu.hit,
    },
  }
}

/** Summarize already-analyzed messages (output of analyzeNormalized). */
function summarizeAnalyzed(analyzed) {
  const acc = blankBucketAccumulator()
  for (const a of analyzed) accumulate(acc, a)
  return finalizeBucket(acc)
}

function sortGroups(groups) {
  return groups.sort((a, b) => {
    const cnyDiff = (b.priced.cny || 0) - (a.priced.cny || 0)
    if (Math.abs(cnyDiff) > 1e-12) return cnyDiff
    if (b.messages !== a.messages) return b.messages - a.messages
    return String(a.key).localeCompare(String(b.key))
  })
}

function groupAnalyzed(analyzed, keyFn, metaFn) {
  const groups = new Map()
  for (const a of analyzed) {
    const key = keyFn(a)
    let group = groups.get(key)
    if (!group) {
      group = { key, items: [], meta: metaFn ? metaFn(a) : {} }
      groups.set(key, group)
    }
    group.items.push(a)
  }
  const out = []
  for (const group of groups.values()) {
    out.push({
      ...group.meta,
      key: group.key,
      ...summarizeAnalyzed(group.items),
    })
  }
  return sortGroups(out)
}

/**
 * Aggregate assistant messages.
 * Options: { freeModels?: Set<string>|Array, now?: number }.
 * Raw OpenCode messages or normalized records are both accepted.
 */
function aggregateMessages(messages, options = {}) {
  const freeSet =
    options.freeSet instanceof Set ? options.freeSet : normalizeFreeSet(options.freeModels)
  const analyzed = []
  let invalid = 0
  const list = Array.isArray(messages) ? messages : []
  for (const raw of list) {
    const n = raw && raw.__normalized ? raw : normalizeMessage(raw, raw && raw._meta ? raw._meta : {})
    if (!n) {
      invalid++
      continue
    }
    const a = analyzeNormalized(n, { ...options, freeSet })
    if (a) analyzed.push(a)
    else invalid++
  }

  const overall = summarizeAnalyzed(analyzed)
  const byModel = groupAnalyzed(
    analyzed,
    (a) => a.modelKey,
    (a) => ({
      providerID: a.providerID,
      modelID: a.modelID,
      modelKey: a.modelKey,
      kind: a.kind,
      rowId: a.rowId,
      rowLabel: a.rowLabel,
      modelLabel: a.kind === "priced" ? a.rowLabel : a.modelID || a.rowLabel,
    }),
  )
  const bySession = groupAnalyzed(
    analyzed,
    (a) => a.sessionId ?? "unknown",
    (a) => ({
      sessionId: a.sessionId,
      sessionTitle: a.sessionTitle,
      directory: a.directory,
      parentID: a.parentID,
    }),
  )
  const byProject = groupAnalyzed(
    analyzed,
    (a) => a.directory ?? "unknown",
    (a) => ({ directory: a.directory }),
  )

  return {
    generatedAt: Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now(),
    analyzed,
    invalid,
    overall,
    byModel,
    bySession,
    byProject,
  }
}

/** Find a project group by directory (case-insensitive on Windows paths). */
function projectGroupFor(aggregate, directory) {
  if (!aggregate || !directory) return null
  const target = String(directory).replace(/[\\/]+$/, "").toLowerCase()
  for (const group of aggregate.byProject || []) {
    if (!group.directory) continue
    const key = String(group.directory).replace(/[\\/]+$/, "").toLowerCase()
    if (key === target) return group
  }
  return null
}

/** The free model keys currently reported by OpenCode's model catalog. */
function freeModelsFromCatalog(entries) {
  const set = new Set()
  if (!Array.isArray(entries)) return set
  for (const entry of entries) {
    if (!entry || entry.free !== true) continue
    const provider = entry.providerId ?? entry.providerID ?? entry.provider
    const model = entry.modelId ?? entry.modelID ?? entry.id ?? entry.model
    if (provider && model) set.add(`${provider}/${model}`.toLowerCase())
  }
  return set
}

module.exports = {
  PRICING_ROWS,
  findPriceRow,
  priceAt,
  freeReferenceRow,
  offPeakCostCny,
  HOLIDAY_RANGES,
  HOLIDAYS,
  beijingParts,
  holidayNameAt,
  offDayInfoAt,
  isPeakAt,
  nextFlipAt,
  marketStateAt,
  formatCountdown,
  formatBeijingDateTime,
  formatBeijingDateTimeSeconds,
  formatBeijingFull,
  formatCny,
  formatTokens,
  formatInt,
  formatHitRate,
  normalizeTokens,
  emptyTokens,
  addTokens,
  tokenMetrics,
  cacheHitStats,
  normalizeFreeSet,
  isFreeModel,
  resolvePricing,
  normalizeMessage,
  analyzeNormalized,
  summarizeAnalyzed,
  aggregateMessages,
  projectGroupFor,
  freeModelsFromCatalog,
}
