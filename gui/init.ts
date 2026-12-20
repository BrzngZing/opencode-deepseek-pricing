const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const {
  PRICING_ROWS,
  aggregateMessages,
  formatBeijingDateTime,
  formatBeijingDateTimeSeconds,
  formatCny,
  formatCountdown,
  formatHitRate,
  formatInt,
  formatTokens,
  freeModelsFromCatalog,
  marketStateAt,
  normalizeMessage,
  summarizeAnalyzed,
} = require("./pricing.ts")

const EMPTY_SUMMARY = summarizeAnalyzed([])
const DAY_MS = 24 * 60 * 60 * 1000

function normalizeDirectory(directory) {
  return String(directory ?? "")
    .trim()
    .replace(/\//g, "\\")
    .replace(/\\+$/g, "")
    .toLowerCase()
}

function sameDirectory(a, b) {
  const na = normalizeDirectory(a)
  const nb = normalizeDirectory(b)
  return na !== "" && na === nb
}

function baseName(path) {
  const clean = String(path ?? "").replace(/[\\/]+$/g, "")
  const index = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"))
  return index >= 0 ? clean.slice(index + 1) || clean : clean
}

function compareGroups(a, b) {
  const cnyDiff = (b.priced?.cny ?? 0) - (a.priced?.cny ?? 0)
  if (Math.abs(cnyDiff) > 1e-9) return cnyDiff
  const msgDiff = (b.messages ?? 0) - (a.messages ?? 0)
  if (msgDiff !== 0) return msgDiff
  return String(a.key ?? "").localeCompare(String(b.key ?? ""))
}

function summaryAmountText(stats, digits = 4) {
  if (stats.priced.messages > 0) return formatCny(stats.priced.cny, digits)
  if (stats.unpriced.messages > 0) return "未计价"
  return "¥0.00"
}

function priceTriplet(price) {
  return `${price.cacheHit} / ${price.cacheMiss} / ${price.output}`
}

module.exports = plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout")
  const Server = ctx.GetService("Server")
  const Models = ctx.GetService("Models")
  const Sessions = ctx.GetService("Sessions")
  const changed = ctx.CreateSignal()
  const tick = ctx.CreateSignal()
  const scopeChanged = ctx.CreateSignal()

  let disposed = false
  let state = {
    status: "idle",
    loading: false,
    error: "",
    aggregate: null,
    updatedAt: 0,
  }
  let scopeMode = "24h"
  let running = false
  let queued = false
  let queuedForce = false
  let refreshTimer = null

  const sessionCache = new Map()
  const scopeCache = new WeakMap()

  function updateState(next) {
    state = next
    if (!disposed) {
      try {
        changed.Fire()
      } catch (error) {
        throw error
      }
    }
  }

  function setScope(value) {
    const next = value === "all" ? "all" : value === "session" ? "session" : "24h"
    if (next === scopeMode) return
    scopeMode = next
    if (!disposed) scopeChanged.Fire()
  }

  async function requestJson(path) {
    const res = await Server.RequestAsync("GET", path)
    if (!res || !res.ok) {
      const json = res && res.json
      const detail =
        (json && (json.error || json.message || json.data?.message)) ||
        (res && (res.error || res.text)) ||
        `HTTP ${res ? res.status : "?"}`
      const message = typeof detail === "string" ? detail : JSON.stringify(detail)
      throw new Error(message ? message.slice(0, 400) : `HTTP ${res ? res.status : "?"}`)
    }
    if (res.json !== undefined && res.json !== null) return res.json
    if (typeof res.text === "string" && res.text.length > 0) return JSON.parse(res.text)
    return null
  }

  async function fetchAllSessions() {
    const all = []
    const seen = new Set()
    let cursor = null
    for (let page = 0; page < 100; page++) {
      const path = cursor
        ? `/api/session?limit=100&cursor=${encodeURIComponent(cursor)}`
        : "/api/session?limit=100"
      const json = await requestJson(path)
      const items = Array.isArray(json?.data) ? json.data : []
      for (const session of items) {
        if (!session || !session.id || seen.has(session.id)) continue
        seen.add(session.id)
        all.push(session)
      }
      const next = json?.cursor?.next ?? null
      if (!next || items.length === 0) break
      cursor = next
    }
    return all
  }

  async function fetchAssistantMessages(sessionID, meta) {
    const records = []
    let cursor = null
    for (let page = 0; page < 2000; page++) {
      const path = cursor
        ? `/api/session/${encodeURIComponent(sessionID)}/message?type=assistant&limit=100&cursor=${encodeURIComponent(cursor)}`
        : `/api/session/${encodeURIComponent(sessionID)}/message?type=assistant&limit=100&order=asc`
      const json = await requestJson(path)
      const items = Array.isArray(json?.data) ? json.data : []
      for (const raw of items) {
        const normalized = normalizeMessage(raw, meta)
        if (normalized) records.push(normalized)
      }
      const next = json?.cursor?.next ?? null
      if (!next || items.length === 0) break
      cursor = next
    }
    return records
  }

  function sessionSignature(session) {
    return JSON.stringify([
      session.id,
      session.time?.updated ?? 0,
      session.cost ?? 0,
      session.tokens ?? null,
      session.title ?? "",
      session.location?.directory ?? "",
      session.parentID ?? "",
    ])
  }

  function refresh(force = false) {
    if (disposed) return
    if (running) {
      queued = true
      queuedForce = queuedForce || Boolean(force)
      return
    }
    running = true
    const hadData = Boolean(state.aggregate)
    updateState({
      ...state,
      status: hadData ? "ready" : "loading",
      loading: true,
      error: "",
    })

    task.spawn(async () => {
      try {
        let freeModels = new Set()
        try {
          freeModels = freeModelsFromCatalog(Models.List() ?? [])
        } catch {
          freeModels = new Set()
        }

        const sessions = await fetchAllSessions()
        const seen = new Set()
        const records = []

        for (const session of sessions) {
          if (!session?.id) continue
          seen.add(session.id)
          const signature = sessionSignature(session)
          let entry = sessionCache.get(session.id)
          if (force || !entry || entry.signature !== signature) {
            const meta = {
              sessionId: session.id,
              sessionTitle: session.title ?? "",
              directory: session.location?.directory ?? null,
              parentID: session.parentID ?? null,
            }
            const nextRecords = await fetchAssistantMessages(session.id, meta)
            entry = { signature, records: nextRecords }
            sessionCache.set(session.id, entry)
          }
          for (const record of entry.records) records.push(record)
        }

        for (const id of [...sessionCache.keys()]) {
          if (!seen.has(id)) sessionCache.delete(id)
        }

        const aggregate = aggregateMessages(records, { freeModels, now: Date.now() })
        running = false
        if (disposed) return
        updateState({
          status: "ready",
          loading: false,
          error: "",
          aggregate,
          updatedAt: Date.now(),
        })
      } catch (error) {
        running = false
        if (disposed) return
        const message = error && error.message ? String(error.message) : String(error || "未知错误")
        updateState({
          ...state,
          status: state.aggregate ? "ready" : "error",
          loading: false,
          error: message,
        })
      }

      if (!disposed && queued) {
        const nextForce = queuedForce
        queued = false
        queuedForce = false
        refresh(nextForce)
      }
    })
  }

  function scheduleRefresh(delay = 1800) {
    if (disposed) return
    if (refreshTimer != null) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      refresh(false)
    }, delay)
  }

  function groupModels(analyzed) {
    const modelBuckets = new Map()
    for (const item of analyzed) {
      let bucket = modelBuckets.get(item.modelKey)
      if (!bucket) {
        bucket = {
          meta: {
            key: item.modelKey,
            providerID: item.providerID,
            modelID: item.modelID,
            modelKey: item.modelKey,
            kind: item.kind,
            rowId: item.rowId,
            rowLabel: item.rowLabel,
          },
          items: [],
        }
        modelBuckets.set(item.modelKey, bucket)
      }
      bucket.items.push(item)
    }
    return [...modelBuckets.values()]
      .map((bucket) => ({
        ...bucket.meta,
        key: bucket.meta.key,
        ...summarizeAnalyzed(bucket.items),
      }))
      .sort(compareGroups)
  }

  function buildScopeView(aggregate, directory, mode, sessionId, now) {
    if (!aggregate) return null
    if (mode === "all") {
      return {
        mode: "all",
        directory: "全部项目",
        rangeText: `全部 ${aggregate.byProject.length} 个项目目录 · 全部历史`,
        summary: aggregate.overall,
        sessions: aggregate.bySession,
        models: aggregate.byModel,
        projects: aggregate.byProject,
        messageCount: aggregate.overall.messages,
        sessionCount: aggregate.bySession.length,
        projectCount: aggregate.byProject.length,
      }
    }

    const group = sessionId
      ? aggregate.bySession.find((item) => item.sessionId === sessionId)
      : null
    const cutoff = Number(now) - DAY_MS
    const allSessionAnalyzed = sessionId
      ? aggregate.analyzed.filter((item) => item.sessionId === sessionId)
      : []
    const is24h = mode !== "session"
    const analyzed = is24h
      ? allSessionAnalyzed.filter(
          (item) => item.timestamp != null && item.timestamp >= cutoff,
        )
      : allSessionAnalyzed
    const summary = is24h ? summarizeAnalyzed(analyzed) : group ?? summarizeAnalyzed(analyzed)
    const targetDirectory = group?.directory ?? (directory || "")
    const title = group?.sessionTitle || sessionId || "未命名会话"
    const sessionMeta = {
      key: sessionId ?? "unknown",
      sessionId,
      sessionTitle: group?.sessionTitle ?? null,
      directory: targetDirectory || null,
      parentID: group?.parentID ?? null,
    }
    const currentSessionEntry = is24h
      ? sessionId
        ? [{ ...sessionMeta, ...summary }]
        : []
      : group
        ? [group]
        : []
    return {
      mode: is24h ? "24h" : "session",
      directory: targetDirectory || "未识别项目",
      rangeText: is24h
        ? `当前会话 · 最近 24 小时：${title}（${sessionId || "—"}）${targetDirectory ? ` · ${targetDirectory}` : ""}`
        : `当前会话 · 全部历史：${title}（${sessionId || "—"}）${targetDirectory ? ` · ${targetDirectory}` : ""}`,
      summary,
      sessions: currentSessionEntry,
      models: groupModels(analyzed),
      projects: [],
      messageCount: analyzed.length,
      sessionCount: sessionId ? 1 : 0,
      projectCount: 0,
      windowStart: is24h ? cutoff : null,
    }
  }

  function getScopeView(aggregate, directory, mode, sessionId, now) {
    if (!aggregate) return null
    // The 24-hour window moves with the clock, so rebuild session scopes per render.
    if (mode !== "all") {
      return buildScopeView(aggregate, directory, mode === "session" ? "session" : "24h", sessionId, now)
    }
    let byKey = scopeCache.get(aggregate)
    if (!byKey) {
      byKey = new Map()
      scopeCache.set(aggregate, byKey)
    }
    if (byKey.has("all")) return byKey.get("all")
    const view = buildScopeView(aggregate, directory, "all", sessionId, now)
    byKey.set("all", view)
    return view
  }

  function resolveDirectory(props) {
    if (props?.directory) return props.directory
    try {
      const session = Sessions.Get(props?.sessionId)
      if (session?.directory) return session.directory
    } catch {
      // ignore service lookup failures and use the cached aggregate below
    }
    const cached = state.aggregate?.bySession?.find((item) => item.sessionId === props?.sessionId)
    return cached?.directory ?? ""
  }

  function sectionCard(key, title, subtitle, children) {
    return ui.frame(
      {
        key,
        direction: "col",
        w: "full",
        pad: 12,
        gap: 8,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 10,
      },
      [
        ui.col({ w: "full", gap: 2 }, [
          ui.text(title, { size: 13, weight: "semibold", color: "text-strong" }),
          subtitle
            ? ui.text(subtitle, { size: 11, color: "text-weak", wrap: true })
            : null,
        ]),
        ...(children || []).filter(Boolean),
      ],
    )
  }

  function kpiCard(key, label, value, sub, options = {}) {
    return ui.frame(
      {
        key,
        direction: "col",
        grow: 1,
        minW: 150,
        pad: 12,
        gap: 4,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 10,
      },
      [
        ui.text(label, { size: 11, color: "text-weak" }),
        ui.text(value, {
          size: options.valueSize ?? 22,
          weight: "semibold",
          color: options.color ?? "text-strong",
          mono: true,
          tabular: true,
        }),
        ui.text(sub, { size: 10, color: "text-weaker", wrap: true }),
      ],
    )
  }

  function kvRow(label, value, options = {}) {
    return ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
      ui.text(label, { size: 12, color: "text-weak", grow: 1 }),
      ui.text(value, {
        size: options.size ?? 12,
        weight: options.weight ?? "medium",
        color: options.color ?? "text-strong",
        mono: options.mono ?? true,
        tabular: true,
      }),
    ])
  }

  function tokenRow(key, label, value, total, tone) {
    const pct = total > 0 ? (value / total) * 100 : 0
    return ui.col({ key, w: "full", gap: 3 }, [
      ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
        ui.text(label, { size: 11, color: "text-weak", grow: 1 }),
        ui.text(`${formatTokens(value)} · ${formatInt(value)}`, {
          size: 11,
          color: "text-strong",
          mono: true,
          tabular: true,
        }),
      ]),
      ui.progressBar({ value: pct, max: 100, tone, height: 4 }),
    ])
  }

  function tokenBucketBlock(prefix, bucket) {
    const total = bucket.totalTokens || 0
    return [
      tokenRow(`${prefix}-input`, "未命中输入（input）", bucket.tokens.input, total, "neutral"),
      tokenRow(`${prefix}-read`, "缓存命中读（cache.read）", bucket.tokens.cacheRead, total, "success"),
      tokenRow(`${prefix}-write`, "缓存写入（cache.write）", bucket.tokens.cacheWrite, total, "warning"),
      tokenRow(
        `${prefix}-output`,
        `输出（output ${formatInt(bucket.tokens.output)} + reasoning ${formatInt(bucket.tokens.reasoning)}）`,
        bucket.outputTotal,
        total,
        "accent",
      ),
    ]
  }

  function splitCounts(stats) {
    const parts = [`付费 ${formatInt(stats.priced.messages)}`]
    if (stats.free.messages > 0 || stats.priced.messages === 0) {
      parts.push(`免费 ${formatInt(stats.free.messages)}`)
    }
    if (stats.unpriced.messages > 0) parts.push(`未计价 ${formatInt(stats.unpriced.messages)}`)
    return parts.join(" / ")
  }

  function freeReferenceNote(free) {
    if (!free || free.referenceMessages <= 0 || free.referenceCny <= 0) return ""
    return ` · 按官方价目参考 ${formatCny(free.referenceCny, 2)}（不计费）`
  }

  function errorBanner(view) {
    return ui.frame(
      {
        key: "error",
        direction: "col",
        w: "full",
        pad: 10,
        gap: 6,
        fill: "surface-1",
        border: "status-danger",
        borderWidth: 1,
        radius: 8,
      },
      [
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.icon("circle-exclamation", { size: 16, color: "status-danger" }),
          ui.text("刷新失败", { size: 12, weight: "semibold", color: "status-danger" }),
          ui.spacer({ grow: 1 }),
          ui.button({
            text: "重试",
            size: "small",
            variant: "outline",
            disabled: state.loading,
            loading: state.loading,
            onPress: view.Handler(() => refresh(true)),
          }),
        ]),
        ui.text(state.error || "未知错误", { size: 11, color: "text-weak", wrap: true }),
      ],
    )
  }

  function renderHeader(view, props) {
    const market = marketStateAt(Date.now())
    const directory = resolveDirectory(props)
    let text = `${market.shortLabel} · 正在读取计费…`
    let stats = EMPTY_SUMMARY
    if (!state.aggregate) {
      if (state.status === "error") text = `${market.shortLabel} · 人民币统计加载失败`
    } else {
      const scope = getScopeView(state.aggregate, directory, "24h", props.sessionId, market.ts)
      stats = scope ? scope.summary : EMPTY_SUMMARY
      const paidCount = stats.priced.messages
      const freeCount = stats.free.messages
      if (stats.messages === 0) {
        text = `${market.shortLabel}时 · 暂无消息`
      } else if (props.compact) {
        const parts = [market.shortLabel, formatCountdown(market.countdownMs)]
        if (paidCount > 0 || freeCount > 0) parts.push(formatCny(stats.priced.cny, 2))
        else parts.push(`未计价 ${formatInt(stats.unpriced.messages)} 条`)
        text = parts.join(" · ")
      } else {
        const parts = [
          `${market.shortLabel}时`,
          `${formatCountdown(market.countdownMs)} 后转${market.nextShortLabel}`,
        ]
        if (paidCount > 0 || freeCount > 0) parts.push(formatCny(stats.priced.cny, 2))
        else parts.push(`未计价 ${formatInt(stats.unpriced.messages)} 条`)
        const hit = paidCount > 0 ? stats.priced.hit : stats.hit
        if (paidCount > 0 || freeCount > 0) parts.push(`命中 ${formatHitRate(hit.rate)}`)
        text = parts.join(" · ")
      }
    }
    const paidHelp =
      stats.priced.messages > 0
        ? `当前会话最近 24 小时付费估算 ${formatCny(stats.priced.cny, 4)}（${formatInt(stats.priced.messages)} 条付费回复，仅 DeepSeek 付费模型）`
        : "当前会话最近 24 小时暂无付费回复"
    const freeHelp =
      stats.free.messages > 0
        ? `；最近 24 小时免费使用额度 ${formatInt(stats.free.messages)} 条回复，实际 ¥0.00${freeReferenceNote(stats.free)}，不计入付费合计`
        : ""
    const help = `${market.label}（${market.reasonText}）。下次${market.nextLabel}：${formatBeijingDateTime(market.nextFlipAt)}（北京时间）。${paidHelp}${freeHelp}。点击打开计费明细（可切换 24 小时内 / 当前会话 / 全部项目）；原生 USD 保持不变。`
    return ui.button({
      key: "ds-pricing-header",
      text,
      icon: "clock",
      size: "small",
      variant: "outline",
      help,
      onPress: view.Handler(() => Layout.OpenPanel("main", { sessionId: props.sessionId })),
    })
  }

  function renderPanel(view, props) {
    const market = marketStateAt(Date.now())
    const directory = resolveDirectory(props)
    const mode = scopeMode
    const scope = state.aggregate
      ? getScopeView(state.aggregate, directory, mode, props.sessionId, market.ts)
      : null
    const stats = scope ? scope.summary : EMPTY_SUMMARY
    const children = []

    children.push(
      ui.row({ key: "title-row", w: "full", align: "center", justify: "between", gap: 8 }, [
        ui.col({ gap: 2, grow: 1 }, [
          ui.text("DeepSeek 计费", { size: 18, weight: "semibold", color: "text-strong" }),
          ui.text("当前会话 24 小时内默认 · 付费与免费使用额度分列 · 不修改原生右上角 USD", {
            size: 11,
            color: "text-weak",
            wrap: true,
          }),
        ]),
        ui.button({
          text: "刷新",
          icon: "refresh",
          size: "small",
          variant: "outline",
          disabled: state.loading,
          loading: state.loading,
          onPress: view.Handler(() => refresh(true)),
        }),
      ]),
    )

    if (state.error) children.push(errorBanner(view))

    children.push(
      ui.frame(
        {
          key: "period-card",
          direction: "col",
          w: "full",
          pad: 12,
          gap: 8,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
          radius: 10,
        },
        [
          ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
            ui.icon("clock", {
              size: 18,
              color: market.peak ? "status-warning" : "status-success",
            }),
            ui.text(`当前：${market.label}`, { size: 16, weight: "semibold", color: "text-strong" }),
            ui.badge({
              text: market.peak ? "峰时 ×2" : "谷时 基准价",
              variant: market.peak ? "warning" : "success",
            }),
            ui.spacer({ grow: 1 }),
            ui.text(`北京时间 ${formatBeijingDateTimeSeconds(market.ts)}`, {
              size: 11,
              color: "text-weak",
              mono: true,
              tabular: true,
            }),
          ]),
          ui.text(market.reasonText, { size: 12, color: "text-base", wrap: true }),
          ui.row({ w: "full", align: "center", justify: "between", gap: 8, wrap: true }, [
            ui.text(
              `距下次转${market.nextShortLabel}时（${formatBeijingDateTime(market.nextFlipAt)} 北京时间）`,
              { size: 12, color: "text-weak", grow: 1, wrap: true },
            ),
            ui.text(formatCountdown(market.countdownMs), {
              size: 18,
              weight: "semibold",
              mono: true,
              tabular: true,
              color: market.peak ? "status-warning" : "status-success",
            }),
          ]),
          ui.text(
            "峰时：工作日 09:00–12:00、14:00–18:00（北京时间 UTC+8）；其余时段、周末及法定节假日为谷时，峰时按谷价 ×2。",
            { size: 11, color: "text-weaker", wrap: true },
          ),
        ],
      ),
    )

    if (!state.aggregate) {
      children.push(
        sectionCard(
          "status-card",
          state.status === "error" ? "尚未加载统计" : "正在加载统计",
          state.status === "error"
            ? "未能读取会话计费数据，可点击右上角刷新重试。"
            : "正在读取所有会话的 assistant 消息，首次聚合需要几秒钟，请稍候…",
          [],
        ),
      )
      return ui.col(
        { key: "panel-root", w: "full", h: "full", pad: 16, gap: 12, fill: "bg-base", scrollY: true },
        children,
      )
    }

    // Scope selector
    children.push(
      ui.frame(
        {
          key: "scope-row",
          direction: "col",
          w: "full",
          pad: 10,
          gap: 6,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
          radius: 10,
        },
        [
          ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
            ui.tabs({
              value: mode,
              size: "small",
              variant: "pill",
              items: [
                { id: "24h", label: "24 小时内" },
                { id: "session", label: "当前会话" },
                { id: "all", label: "全部项目" },
              ],
              onChange: view.Handler((event) => setScope(event.value)),
            }),
            ui.text(
              mode === "24h"
                ? `${formatInt(scope.messageCount)} 条回复 · 最近 24 小时`
                : mode === "session"
                  ? `${formatInt(scope.messageCount)} 条回复 · 当前会话全部历史`
                  : `${scope.projectCount} 个项目 · ${formatInt(scope.sessionCount)} 个会话 · ${formatInt(scope.messageCount)} 条回复`,
              { size: 11, color: "text-weak", grow: 1, wrap: true },
            ),
          ]),
          ui.text(`范围：${scope.rangeText || scope.directory}`, {
            size: 10,
            color: "text-weaker",
            wrap: true,
          }),
          ui.text(
            mode === "24h"
              ? "统计窗口：仅统计当前会话中完成时间距今 24 小时以内的 assistant 回复；付费与免费使用额度分别统计。"
              : mode === "session"
                ? "当前会话：统计本会话全部历史回复（含早于 24 小时的消息），不含其他会话；付费与免费使用额度分别统计。"
                : "提示：「全部项目」汇总本机所有项目和全部历史消息；只看当前会话请切回「24 小时内」或「当前会话」。",
            { size: 10, color: "text-weaker", wrap: true },
          ),
        ],
      ),
    )

    // KPI cards: paid usage and free usage quota are shown as separate headline metrics.
    const freeSubParts = []
    if (stats.free.messages > 0) {
      freeSubParts.push("实际 ¥0.00")
      freeSubParts.push(`${formatTokens(stats.free.totalTokens)} tok`)
      if (stats.free.referenceMessages > 0) {
        freeSubParts.push(`按官方价目参考 ${formatCny(stats.free.referenceCny, 2)}`)
      }
      freeSubParts.push("不计入付费合计")
    } else {
      freeSubParts.push(
        mode === "24h"
          ? "最近 24 小时没有免费模型回复"
          : mode === "session"
            ? "当前会话没有免费模型回复"
            : "当前范围没有免费模型回复",
      )
    }
    children.push(
      ui.row({ key: "kpis", w: "full", gap: 8, wrap: true, align: "stretch" }, [
        kpiCard(
          "kpi-cny",
          "付费使用（DeepSeek 官方价目）",
          formatCny(stats.priced.cny, 4),
          `付费回复 ${formatInt(stats.priced.messages)} 条 · 仅统计 DeepSeek 付费模型`,
          { valueSize: 24 },
        ),
        kpiCard(
          "kpi-free",
          "免费使用额度（免费模型）",
          `${formatInt(stats.free.messages)} 条回复`,
          freeSubParts.join(" · "),
          {
            valueSize: 20,
            color: stats.free.messages > 0 ? "status-success" : "text-weak",
          },
        ),
        kpiCard(
          "kpi-paid-hit",
          "缓存命中率（DeepSeek 付费）",
          stats.priced.hit.text,
          `命中 ${formatTokens(stats.priced.hit.hitTokens)} / 计费输入 ${formatTokens(stats.priced.hit.promptTokens)}`,
          { valueSize: 20 },
        ),
        kpiCard(
          "kpi-premium",
          "峰时加价",
          formatCny(stats.priced.peakPremiumCny, 4),
          `峰时回复 ${formatInt(stats.priced.peakMessages)} 条；相对全谷基线`,
          { valueSize: 20 },
        ),
      ]),
    )

    // Paid cost breakdown + separate free usage quota
    const costChildren = [
      kvRow(
        "峰时消息费用",
        `${formatCny(stats.priced.peakCny, 4)} · ${formatInt(stats.priced.peakMessages)} 条`,
        { color: stats.priced.peakMessages > 0 ? "status-warning" : "text-base" },
      ),
      kvRow(
        "谷时消息费用",
        `${formatCny(stats.priced.offPeakCny, 4)} · ${formatInt(stats.priced.offPeakMessages)} 条`,
        { color: "status-success" },
      ),
      kvRow("峰时加价（实际 − 全谷基线）", formatCny(stats.priced.peakPremiumCny, 4)),
      kvRow("全按谷价基线（参考）", formatCny(stats.priced.baselineCny, 4)),
      ui.divider(),
      kvRow("付费合计（实际估算）", formatCny(stats.priced.cny, 4), { weight: "semibold" }),
      ui.divider(),
      kvRow(
        "免费使用额度（免费模型）",
        `${formatInt(stats.free.messages)} 条回复 · ¥0.00`,
        { color: "status-success" },
      ),
    ]
    if (stats.free.messages > 0 && stats.free.referenceMessages > 0) {
      costChildren.push(
        kvRow(
          "免费使用按官方价目参考（不计费）",
          formatCny(stats.free.referenceCny, 4),
          { color: "text-base" },
        ),
      )
    }
    if (stats.free.messages > 0) {
      costChildren.push(
        ui.text(
          `免费使用额度 ${formatInt(stats.free.messages)} 条回复实际计费 ¥0.00${freeReferenceNote(stats.free)}；完全不计入上方付费合计。`,
          { size: 11, color: "text-weak", wrap: true },
        ),
      )
    }
    if (stats.unpriced.messages > 0) {
      costChildren.push(
        ui.text(
          `未计价模型 ${formatInt(stats.unpriced.messages)} 条回复：不在官方 DeepSeek 价表内，不计入付费合计`,
          { size: 11, color: "text-weak", wrap: true },
        ),
      )
    }
    children.push(
      sectionCard(
        "cost-card",
        "付费费用拆分（DeepSeek 付费模型）",
        "仅统计 DeepSeek 付费模型；峰时 = 谷价 ×2；按每条 assistant 消息完成时间（completed ?? created）判定；免费使用额度单列",
        costChildren,
      ),
    )

    // Tokens and cache hit: paid and free usage are separated, then summed as all models.
    const tokenChildren = [
      ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
        ui.text("付费使用（DeepSeek 付费模型）", { size: 12, weight: "semibold", color: "text-strong" }),
        ui.badge({ text: `付费 ${formatInt(stats.priced.messages)} 条`, variant: "accent" }),
        ui.spacer({ grow: 1 }),
        ui.text(formatCny(stats.priced.cny, 4), {
          size: 12,
          weight: "semibold",
          mono: true,
          tabular: true,
        }),
      ]),
      ...tokenBucketBlock("paid", stats.priced),
      kvRow(
        "付费缓存命中率",
        `${stats.priced.hit.text}（命中 ${formatInt(stats.priced.hit.hitTokens)} / 计费输入 ${formatInt(stats.priced.hit.promptTokens)}）`,
      ),
      kvRow(
        "付费 Token 合计",
        `${formatInt(stats.priced.totalTokens)}（${formatTokens(stats.priced.totalTokens)}）`,
      ),
      ui.divider(),
      ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
        ui.text("免费使用额度（免费模型）", { size: 12, weight: "semibold", color: "text-strong" }),
        ui.badge({ text: `免费 ${formatInt(stats.free.messages)} 条`, variant: "success" }),
        ui.spacer({ grow: 1 }),
        ui.text("实际 ¥0.00", {
          size: 12,
          weight: "semibold",
          color: "status-success",
          mono: true,
          tabular: true,
        }),
      ]),
    ]
    if (stats.free.messages > 0) {
      tokenChildren.push(
        ...tokenBucketBlock("free", stats.free),
        kvRow(
          "免费缓存命中率",
          `${stats.free.hit.text}（命中 ${formatInt(stats.free.hit.hitTokens)} / 计费输入 ${formatInt(stats.free.hit.promptTokens)}）`,
        ),
        kvRow(
          "免费 Token 合计",
          `${formatInt(stats.free.totalTokens)}（${formatTokens(stats.free.totalTokens)}）`,
        ),
      )
      if (stats.free.referenceMessages > 0) {
        tokenChildren.push(
          kvRow(
            "免费使用按官方价目参考（不计费、不计入付费）",
            formatCny(stats.free.referenceCny, 4),
            { color: "text-base" },
          ),
        )
      }
    } else {
      tokenChildren.push(
        ui.text(
          mode === "24h"
            ? "最近 24 小时没有免费模型回复。"
            : mode === "session"
              ? "当前会话没有免费模型回复。"
              : "当前范围没有免费模型回复。",
          {
            size: 11,
            color: "text-weak",
            wrap: true,
          },
        ),
      )
    }
    tokenChildren.push(
      ui.divider(),
      ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
        ui.text("全部模型合计（付费 + 免费 + 未计价）", {
          size: 12,
          weight: "semibold",
          color: "text-strong",
        }),
        ui.spacer({ grow: 1 }),
        ui.text(`${formatInt(stats.totalTokens)} tok`, {
          size: 11,
          color: "text-weak",
          mono: true,
          tabular: true,
        }),
      ]),
      ui.progressBar({
        value: (stats.hit.rate ?? 0) * 100,
        max: 100,
        tone: "success",
        height: 6,
      }),
      kvRow(
        "缓存命中率（全部模型）",
        `${stats.hit.text}（命中 ${formatInt(stats.hit.hitTokens)} / 计费输入 ${formatInt(stats.hit.promptTokens)}）`,
      ),
      kvRow(
        "总 Token（全部模型）",
        `${formatInt(stats.totalTokens)}（${formatTokens(stats.totalTokens)}）`,
      ),
      ui.text(
        "缓存命中率 = 缓存命中读 ÷（未命中输入 + 缓存命中读 + 缓存写入）。无输入时显示 —；部分命中不会四舍五入为 100%。",
        { size: 11, color: "text-weaker", wrap: true },
      ),
    )
    children.push(
      sectionCard(
        "token-card",
        "缓存与 Token（付费 / 免费分列）",
        "四类 token 互斥；reasoning 计入输出且只计一次；付费与免费使用额度分开统计",
        tokenChildren,
      ),
    )

    // Per-model breakdown
    const modelRows = []
    for (let index = 0; index < scope.models.length; index++) {
      const model = scope.models[index]
      const variant = model.kind === "priced" ? "accent" : model.kind === "free" ? "success" : "warning"
      const kindLabel =
        model.kind === "priced" ? "DeepSeek 付费" : model.kind === "free" ? "免费额度" : "未计价"
      const amount =
        model.kind === "priced" ? formatCny(model.priced.cny, 4) : model.kind === "free" ? "¥0.00" : "—"
      const peakSplit =
        model.kind === "priced"
          ? ` · 峰 ${formatInt(model.priced.peakMessages)} / 谷 ${formatInt(model.priced.offPeakMessages)}`
          : ""
      const freeRef = model.kind === "free" ? freeReferenceNote(model.free) : ""
      modelRows.push(
        ui.col({ key: `model:${model.key}`, w: "full", gap: 5 }, [
          ui.row({ w: "full", align: "center", gap: 8 }, [
            ui.col({ grow: 1, minW: 120, gap: 3 }, [
              ui.row({ align: "center", gap: 6, wrap: true }, [
                ui.text(model.rowLabel || model.modelID, {
                  size: 12,
                  weight: "semibold",
                  color: "text-strong",
                }),
                ui.badge({ text: kindLabel, variant }),
              ]),
              ui.text(
                `${model.providerID}/${model.modelID} · ${formatInt(model.messages)} 条回复${peakSplit} · 命中 ${model.hit.text}${freeRef}`,
                { size: 11, color: "text-weak", wrap: true },
              ),
              ui.text(
                `Token ${formatInt(model.totalTokens)} · 输入 ${formatInt(model.tokens.input)} · 读缓存 ${formatInt(model.tokens.cacheRead)} · 写缓存 ${formatInt(model.tokens.cacheWrite)} · 输出含推理 ${formatInt(model.outputTotal)}`,
                { size: 10, color: "text-weaker", wrap: true },
              ),
            ]),
            ui.col({ align: "end", gap: 2, shrink: false }, [
              ui.text(amount, {
                size: 13,
                weight: "semibold",
                color: model.kind === "unpriced" ? "text-weak" : "text-strong",
                mono: true,
                tabular: true,
              }),
              ui.text(`${formatTokens(model.totalTokens)} tok`, {
                size: 10,
                color: "text-weaker",
                mono: true,
                tabular: true,
              }),
            ]),
          ]),
          index < scope.models.length - 1 ? ui.divider() : null,
        ]),
      )
    }
    if (modelRows.length === 0) {
      modelRows.push(ui.text("当前范围暂无 assistant 消息。", { size: 12, color: "text-weak", wrap: true }))
    }
    children.push(
      sectionCard(
        "model-card",
        "模型明细",
        "付费、免费使用额度、未计价分别列示；同一官方模型的不同别名合并计价",
        modelRows,
      ),
    )

    // Project breakdown when looking at all projects
    if (mode === "all") {
      const projectRows = scope.projects.map((project, index) => {
        const name = baseName(project.directory) || project.directory || "未知项目"
        return ui.col({ key: `project:${project.key}`, w: "full", gap: 4 }, [
          ui.row({ w: "full", align: "center", gap: 8 }, [
            ui.col({ grow: 1, minW: 120, gap: 2 }, [
              ui.text(name, { size: 12, weight: "semibold", color: "text-strong", truncate: true }),
              ui.text(
                `${project.directory} · ${formatInt(project.messages)} 条回复（${splitCounts(project)}） · 命中 ${project.hit.text}${freeReferenceNote(project.free)}`,
                { size: 10, color: "text-weaker", wrap: true },
              ),
            ]),
            ui.col({ align: "end", gap: 2, shrink: false }, [
              ui.text(summaryAmountText(project, 4), {
                size: 12,
                weight: "semibold",
                color: "text-strong",
                mono: true,
                tabular: true,
              }),
              ui.text(`${formatTokens(project.totalTokens)} tok`, {
                size: 10,
                color: "text-weaker",
                mono: true,
                tabular: true,
              }),
            ]),
          ]),
          index < scope.projects.length - 1 ? ui.divider() : null,
        ])
      })
      children.push(
        sectionCard(
          "project-card",
          "项目汇总",
          "全部项目 · 含子代理会话 · 付费金额仅统计 DeepSeek 付费模型；免费使用额度单列 ¥0.00",
          projectRows,
        ),
      )
    }

    // Session breakdown
    const sessionRows = scope.sessions.map((session, index) => {
      const name = session.sessionTitle || session.sessionId || "未命名会话"
      return ui.col({ key: `session:${session.key}`, w: "full", gap: 4 }, [
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.col({ grow: 1, minW: 120, gap: 2 }, [
            ui.row({ align: "center", gap: 6, wrap: true }, [
              ui.text(name, { size: 12, weight: "semibold", color: "text-strong", truncate: true }),
              session.parentID ? ui.badge({ text: "子代理", variant: "subtle" }) : null,
            ]),
            ui.text(
              `${session.sessionId} · ${formatInt(session.messages)} 条回复（${splitCounts(session)}） · 命中 ${session.hit.text}${freeReferenceNote(session.free)}`,
              { size: 10, color: "text-weaker", wrap: true },
            ),
            mode === "all" && session.directory
              ? ui.text(session.directory, { size: 10, color: "text-weaker", wrap: true })
              : null,
          ]),
          ui.col({ align: "end", gap: 2, shrink: false }, [
            ui.text(summaryAmountText(session, 4), {
              size: 12,
              weight: "semibold",
              color: "text-strong",
              mono: true,
              tabular: true,
            }),
            ui.text(`${formatTokens(session.totalTokens)} tok`, {
              size: 10,
              color: "text-weaker",
              mono: true,
              tabular: true,
            }),
          ]),
        ]),
        index < scope.sessions.length - 1 ? ui.divider() : null,
      ])
    })
    if (sessionRows.length === 0) {
      sessionRows.push(ui.text("当前范围暂无会话消息。", { size: 12, color: "text-weak", wrap: true }))
    }
    children.push(
      sectionCard(
        "session-card",
        mode === "all"
          ? "会话明细（全部项目）"
          : mode === "session"
            ? "会话明细（当前会话）"
            : "会话明细（当前会话 24 小时内）",
        "包含主会话与子代理会话；展示付费金额与免费使用额度，命中率为该会话全部模型 token 汇总",
        sessionRows,
      ),
    )

    // Official price table
    const pricingRows = PRICING_ROWS.map((row, index) => {
      return ui.col({ key: `price:${row.id}`, w: "full", gap: 3 }, [
        ui.row({ w: "full", align: "center", justify: "between", gap: 8, wrap: true }, [
          ui.text(row.label, { size: 12, weight: "semibold", color: "text-strong" }),
          ui.text(`谷 ${priceTriplet(row.offPeak)} · 峰 ${priceTriplet(row.peak)}`, {
            size: 11,
            color: "text-weak",
            mono: true,
            tabular: true,
          }),
        ]),
        ui.text(
          `别名：${row.aliases.join(", ")} · 单位：元/百万 tokens（缓存命中 / 未命中输入与缓存写入 / 输出）`,
          { size: 10, color: "text-weaker", wrap: true },
        ),
        index < PRICING_ROWS.length - 1 ? ui.divider() : null,
      ])
    })
    children.push(
      sectionCard(
        "pricing-card",
        "DeepSeek 官方人民币价目表",
        "官方人民币基准价，不计算汇率；峰时单价 = 谷时单价 ×2",
        pricingRows,
      ),
    )

    // Formula, rules, limitations
    children.push(
      ui.col({ key: "notes", w: "full", gap: 5 }, [
        ui.text("计算口径与说明", { size: 12, weight: "semibold", color: "text-strong" }),
        ui.text(
          "费用 = [(未命中 input + cache.write) × 未命中价 + cache.read × 命中价 + (output + reasoning) × 输出价] ÷ 1,000,000；峰时单价 ×2。reasoning 计入输出费用，只计一次。",
          { size: 11, color: "text-weak", wrap: true },
        ),
        ui.text(
          "免费与付费分列：付费合计只统计 DeepSeek 付费模型；免费模型（如 opencode/deepseek-v4.1-flash-free、big-pickle）单独统计回复数、token 与命中率，实际计费 ¥0.00，不计入付费合计。带 -free 的 DeepSeek 模型会额外显示按官方价目折算的参考值（标注「不计费」）。未计价表外模型不冒充 ¥0。",
          { size: 11, color: "text-weak", wrap: true },
        ),
        ui.text(
          "统计范围：分为「24 小时内」（默认，当前会话中完成时间 completed ?? created 距今 24 小时以内的 assistant 回复）、「当前会话」（当前会话全部历史回复）与「全部项目」（本机所有项目、所有会话与全部历史，含子代理会话）；三个范围都统计所有模型，只读 OpenCode 本地 API，不写入数据库。",
          { size: 11, color: "text-weak", wrap: true },
        ),
        ui.text(
          "时段规则：固定北京时间 UTC+8；峰时为周一至周五（非法定节假日）09:00–12:00、14:00–18:00；其余时段、周末及法定节假日全天为谷时。调休周末上班日仍按周末谷价。按每条 assistant 消息完成时间（completed ?? created）判定。",
          { size: 11, color: "text-weak", wrap: true },
        ),
        ui.text(
          "局限：本插件按官方目录价估算应付金额，实际扣费以 DeepSeek 账单为准；若 DeepSeek 账号有赠送余额，平台会优先扣减赠送余额，本地 API 无法获知其余额与历史扣减，因此不会把它算作「已免费」。已内置 2026–2027 中国法定节假日，2028 年起暂按普通工作日处理；原生右上角 USD 价格和显示均未修改。",
          { size: 11, color: "text-weak", wrap: true },
        ),
        ui.text(
          `最后刷新：${state.updatedAt ? `${formatBeijingDateTimeSeconds(state.updatedAt)}（北京时间）` : "尚未刷新"}${state.loading ? " · 正在刷新…" : ""}`,
          { size: 10, color: "text-weaker", wrap: true },
        ),
      ]),
    )

    return ui.col(
      { key: "panel-root", w: "full", h: "full", pad: 16, gap: 12, fill: "bg-base", scrollY: true },
      children.filter(Boolean),
    )
  }

  ctx.AddSlot({
    id: "header",
    at: "session.header",
    order: 50,
    render: (view, props) => {
      try {
        if (!props.sessionId) return null
        const version = `h:${props.sessionId}:${props.directory ?? ""}:${props.compact ? 1 : 0}:${changed.Version()}:${tick.Version()}`
        return view.Memo("header", version, () => {
          try {
            return renderHeader(view, props)
          } catch (error) {
            return ui.text("计费 UI 错误：" + String(error && error.message ? error.message : error), {
              size: 11,
              color: "status-danger",
            })
          }
        })
      } catch (error) {
        return ui.text("计费 UI 错误：" + String(error && error.message ? error.message : error), {
          size: 11,
          color: "status-danger",
        })
      }
    },
  })

  ctx.AddPanel({
    id: "main",
    title: "DeepSeek 计费",
    description: "官方人民币峰谷价目、缓存命中与 token 统计",
    icon: "clock",
    launcher: false,
    first: true,
    fallback: true,
    mobile: { title: "DeepSeek 计费", order: 41, kind: "menu", icon: "clock" },
    render: (view, props) => {
      try {
        const version = `p:${props.sessionId}:${props.directory ?? ""}:${props.width}:${props.compact ? 1 : 0}:${changed.Version()}:${tick.Version()}:${scopeChanged.Version()}`
        return view.Memo("panel", version, () => {
          try {
            return renderPanel(view, props)
          } catch (error) {
            return ui.text("计费面板错误：" + String(error && error.message ? error.message : error), {
              size: 12,
              color: "status-danger",
              wrap: true,
            })
          }
        })
      } catch (error) {
        return ui.text("计费面板错误：" + String(error && error.message ? error.message : error), {
          size: 12,
          color: "status-danger",
          wrap: true,
        })
      }
    },
  })

  // Live countdown refresh: header and panel both include tick.Version() in their Memo keys.
  const timer = setInterval(() => {
    try {
      if (!disposed) tick.Fire()
    } catch (error) {
    }
  }, 1000)

  const bootTimer = setTimeout(() => {
    try {
      if (!disposed) refresh(false)
    } catch (error) {
    }
  }, 50)

  ctx.Disposing.Connect(() => {
    disposed = true
    clearInterval(timer)
    clearTimeout(bootTimer)
    if (refreshTimer != null) clearTimeout(refreshTimer)
    refreshTimer = null
  })

  try {
    Server.Connected.Connect((connected) => {
      try {
        if (connected) scheduleRefresh(700)
      } catch (error) {
      }
    })
  } catch (error) {
  }

  for (const eventName of [
    "session.updated",
    "session.idle",
    "session.created",
    "session.deleted",
    "message.updated",
    "message.completed",
  ]) {
    try {
      Server.OnEvent(eventName, { allServers: true }).Connect(() => {
        try {
          scheduleRefresh(eventName.startsWith("message.") ? 1800 : 1500)
        } catch (error) {
        }
      })
    } catch (error) {
    }
  }
})
