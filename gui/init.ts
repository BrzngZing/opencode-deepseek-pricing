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
  projectGroupFor,
  summarizeAnalyzed,
} = require("./pricing.ts")

const EMPTY_SUMMARY = summarizeAnalyzed([])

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
  let scopeMode = "project"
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
    const next = value === "all" ? "all" : "project"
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

  function buildScopeView(aggregate, directory, mode) {
    if (!aggregate) return null
    if (mode === "all") {
      return {
        mode: "all",
        directory: "全部项目",
        summary: aggregate.overall,
        sessions: aggregate.bySession,
        models: aggregate.byModel,
        projects: aggregate.byProject,
        messageCount: aggregate.overall.messages,
        sessionCount: aggregate.bySession.length,
        projectCount: aggregate.byProject.length,
      }
    }

    const group = projectGroupFor(aggregate, directory)
    const targetDirectory = group?.directory ?? (directory || "")
    const analyzed = targetDirectory
      ? aggregate.analyzed.filter((item) => sameDirectory(item.directory, targetDirectory))
      : []
    const summary = group ?? EMPTY_SUMMARY
    const sessions = targetDirectory
      ? aggregate.bySession.filter((item) => sameDirectory(item.directory, targetDirectory))
      : []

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
    const models = [...modelBuckets.values()]
      .map((bucket) => ({
        ...bucket.meta,
        key: bucket.meta.key,
        ...summarizeAnalyzed(bucket.items),
      }))
      .sort(compareGroups)

    return {
      mode: "project",
      directory: targetDirectory || "未识别项目",
      summary,
      sessions,
      models,
      projects: group ? [group] : [],
      messageCount: analyzed.length,
      sessionCount: sessions.length,
      projectCount: group ? 1 : 0,
    }
  }

  function getScopeView(aggregate, directory, mode) {
    if (!aggregate) return null
    let byKey = scopeCache.get(aggregate)
    if (!byKey) {
      byKey = new Map()
      scopeCache.set(aggregate, byKey)
    }
    const key = mode === "all" ? "all" : `project:${normalizeDirectory(directory)}`
    if (byKey.has(key)) return byKey.get(key)
    const view = buildScopeView(aggregate, directory, mode)
    byKey.set(key, view)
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
    if (!state.aggregate) {
      if (state.status === "error") text = `${market.shortLabel} · 人民币统计加载失败`
    } else {
      const scope = getScopeView(state.aggregate, directory, "project")
      const stats = scope ? scope.summary : EMPTY_SUMMARY
      const amount = summaryAmountText(stats, 2)
      if (stats.messages === 0) {
        text = `${market.shortLabel}时 · 暂无消息`
      } else if (props.compact) {
        text = `${market.shortLabel} · ${formatCountdown(market.countdownMs)} · ${amount}`
      } else {
        text = `${market.shortLabel}时 · ${formatCountdown(market.countdownMs)} 后转${market.nextShortLabel} · 命中 ${formatHitRate(stats.hit.rate)} · ${amount}`
      }
    }
    const help = `${market.label}（${market.reasonText}）。下次${market.nextLabel}：${formatBeijingDateTime(market.nextFlipAt)}（北京时间）。点击打开 DeepSeek 官方人民币计费明细；原生 USD 保持不变。`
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
    const scope = state.aggregate ? getScopeView(state.aggregate, directory, mode) : null
    const stats = scope ? scope.summary : EMPTY_SUMMARY
    const children = []

    children.push(
      ui.row({ key: "title-row", w: "full", align: "center", justify: "between", gap: 8 }, [
        ui.col({ gap: 2, grow: 1 }, [
          ui.text("DeepSeek 计费", { size: 18, weight: "semibold", color: "text-strong" }),
          ui.text("独立人民币统计 · 不修改原生右上角 USD", { size: 11, color: "text-weak", wrap: true }),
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
                { id: "project", label: "当前项目" },
                { id: "all", label: "全部项目" },
              ],
              onChange: view.Handler((event) => setScope(event.value)),
            }),
            ui.text(
              `${scope.projectCount} 个项目 · ${formatInt(scope.sessionCount)} 个会话 · ${formatInt(scope.messageCount)} 条回复`,
              { size: 11, color: "text-weak", grow: 1, wrap: true },
            ),
          ]),
          ui.text(`范围：${scope.directory}`, {
            size: 10,
            color: "text-weaker",
            wrap: true,
          }),
        ],
      ),
    )

    // KPI cards
    children.push(
      ui.row({ key: "kpis", w: "full", gap: 8, wrap: true, align: "stretch" }, [
        kpiCard(
          "kpi-cny",
          "人民币估算合计",
          formatCny(stats.priced.cny, 4),
          `DeepSeek 官方价目 · 付费回复 ${formatInt(stats.priced.messages)} 条`,
          { valueSize: 24 },
        ),
        kpiCard(
          "kpi-hit",
          "缓存命中率（全部模型）",
          stats.hit.text,
          `命中 ${formatTokens(stats.hit.hitTokens)} / 计费输入 ${formatTokens(stats.hit.promptTokens)}`,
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

    // Cost breakdown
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
      kvRow("合计（实际估算）", formatCny(stats.priced.cny, 4), { weight: "semibold" }),
    ]
    if (stats.free.messages > 0) {
      costChildren.push(
        ui.text(
          `免费模型 ${formatInt(stats.free.messages)} 条回复：¥0.00（单列，不计入上方合计）`,
          { size: 11, color: "text-weak", wrap: true },
        ),
      )
    }
    if (stats.unpriced.messages > 0) {
      costChildren.push(
        ui.text(
          `未计价模型 ${formatInt(stats.unpriced.messages)} 条回复：不在官方 DeepSeek 价表内，不计入上方合计`,
          { size: 11, color: "text-weak", wrap: true },
        ),
      )
    }
    children.push(
      sectionCard(
        "cost-card",
        "费用拆分（DeepSeek 付费模型）",
        "峰时 = 谷价 ×2；按每条 assistant 消息完成时间（completed ?? created）判定",
        costChildren,
      ),
    )

    // Tokens and cache hit
    const tokens = stats.tokens
    const totalTokens = stats.totalTokens || 0
    children.push(
      sectionCard(
        "token-card",
        "缓存与 Token（全部模型）",
        "四类 token 互斥；reasoning 单列并计入输出费用，只计一次",
        [
          tokenRow("token-input", "未命中输入（input）", tokens.input, totalTokens, "neutral"),
          tokenRow("token-read", "缓存命中读（cache.read）", tokens.cacheRead, totalTokens, "success"),
          tokenRow("token-write", "缓存写入（cache.write）", tokens.cacheWrite, totalTokens, "warning"),
          tokenRow(
            "token-output",
            `输出（output ${formatInt(tokens.output)} + reasoning ${formatInt(tokens.reasoning)}）`,
            stats.outputTotal,
            totalTokens,
            "accent",
          ),
          ui.divider(),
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
            "缓存命中率（DeepSeek 付费）",
            `${stats.priced.hit.text}（命中 ${formatInt(stats.priced.hit.hitTokens)} / 计费输入 ${formatInt(stats.priced.hit.promptTokens)}）`,
          ),
          kvRow(
            "总 Token",
            `${formatInt(stats.totalTokens)}（${formatTokens(stats.totalTokens)}）`,
          ),
          ui.text(
            "缓存命中率 = 缓存命中读 ÷（未命中输入 + 缓存命中读 + 缓存写入）。无输入时显示 —；部分命中不会四舍五入为 100%。",
            { size: 11, color: "text-weaker", wrap: true },
          ),
        ],
      ),
    )

    // Per-model breakdown
    const modelRows = []
    for (let index = 0; index < scope.models.length; index++) {
      const model = scope.models[index]
      const variant = model.kind === "priced" ? "accent" : model.kind === "free" ? "success" : "warning"
      const kindLabel = model.kind === "priced" ? "DeepSeek 付费" : model.kind === "free" ? "免费" : "未计价"
      const amount =
        model.kind === "priced" ? formatCny(model.priced.cny, 4) : model.kind === "free" ? "¥0.00" : "—"
      const peakSplit =
        model.kind === "priced"
          ? ` · 峰 ${formatInt(model.priced.peakMessages)} / 谷 ${formatInt(model.priced.offPeakMessages)}`
          : ""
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
                `${model.providerID}/${model.modelID} · ${formatInt(model.messages)} 条回复${peakSplit} · 命中 ${model.hit.text}`,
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
        "同一官方模型的不同别名合并计价；免费与表外模型单独列示",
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
                `${project.directory} · ${formatInt(project.messages)} 条回复 · 命中 ${project.hit.text}`,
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
          "全部项目 · 含子代理会话 · 人民币仅统计 DeepSeek 付费模型",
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
              `${session.sessionId} · ${formatInt(session.messages)} 条回复 · 命中 ${session.hit.text}`,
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
        mode === "all" ? "会话明细（全部项目）" : "会话明细（当前项目）",
        "包含主会话与子代理会话；命中率为该会话全部模型 token 汇总",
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
          "统计范围：全部项目/当前目录下的所有会话（包含子代理）与所有模型；只读 OpenCode 本地 API，不写入数据库。免费模型单列 ¥0.00，未计价表外模型不冒充 ¥0。",
          { size: 11, color: "text-weak", wrap: true },
        ),
        ui.text(
          "时段规则：固定北京时间 UTC+8；峰时为周一至周五（非法定节假日）09:00–12:00、14:00–18:00；其余时段、周末及法定节假日全天为谷时。调休周末上班日仍按周末谷价。按每条 assistant 消息完成时间（completed ?? created）判定。",
          { size: 11, color: "text-weak", wrap: true },
        ),
        ui.text(
          "局限：官方人民币价目估算，实际扣费以 DeepSeek 账单为准；已内置 2026–2027 中国法定节假日，2028 年起暂按普通工作日处理；原生右上角 USD 价格和显示均未修改。",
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
