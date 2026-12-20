# opencode-deepseek-pricing

OpenCode Desktop 的独立 DeepSeek 人民币计费插件：按 DeepSeek 官方人民币价目与峰谷时段重算费用，正确统计缓存命中率与 token 消耗，并在会话头部提供一个动态的价格时段入口和独立统计面板。

> 原生右上角的 USD 价格与显示**完全不修改**；本插件只读本地 OpenCode API，不写数据库、不覆盖模型价格。

## 功能

- **缓存命中**：`cache.read ÷ (input + cache.read + cache.write)`，四类 token 互斥统计；无输入显示 `—`，部分命中绝不四舍五入成虚假的 `100%`。
- **真实人民币金额（仅付费使用）**：直接使用 DeepSeek 官方人民币价目（元 / 百万 tokens），不做 USD→CNY 汇率换算；区分峰时与谷时，并显示峰时加价、全按谷价基线。**付费合计只统计 DeepSeek 付费模型，免费模型不计入。**
- **免费使用额度与付费使用分列**：
  - 头部胶囊与面板默认显示**当前会话 24 小时内**：`峰/谷时 · 倒计时 · 人民币金额 · 缓存命中率`，只统计完成时间距今 24 小时以内的回复，金额只含 DeepSeek 付费模型；免费使用条数在面板与悬浮提示中查看。
  - 面板顶部 KPI 明确分成「付费使用（DeepSeek 官方价目）」与「免费使用额度（免费模型）」两张卡片；费用拆分卡把免费使用额度单列为 `¥0.00`，并说明不计入付费合计。
  - 缓存与 Token 卡分为「付费使用」「免费使用额度」「全部模型合计」三部分，各自展示四桶 token、命中率与 token 合计；模型、会话、项目明细也分别标注付费 / 免费条数。
  - 对 `-free` 后缀且能对应官方 DeepSeek 型号的免费模型（如 `opencode/deepseek-v4.1-flash-free`），额外显示按官方价目折算的**参考值**（例如「按官方价目参考 ¥x.xx（不计费）」）；它只是说明免费额度省下了多少，不进入任何付费合计。
- **动态价格时段 UI**：
  - 会话头部（`session.header`）独立胶囊：`峰/谷时 · 距下次切换倒计时 · 人民币金额 · 命中率`（窄布局自动缩短；按当前会话最近 24 小时内的 DeepSeek 付费模型统计）。
  - 点击胶囊打开独立侧栏页面「DeepSeek 计费」（像内置 Context 一样的单独标签页），展示当前时段、原因、下次切换时刻与每秒倒计时、付费与免费使用分列、峰谷费用拆分、token 四桶、逐模型/会话/项目明细、官方价目表和计算口径。
  - 秒级倒计时实时刷新；会话消息变化后自动防抖刷新，也可手动刷新。
- **统计范围**：分为三个标签，均已移除「当前项目」范围：
  - **24 小时内**（默认）：只统计当前会话中完成时间 `completed ?? created` 距今 24 小时内的 assistant 回复；
  - **当前会话**：统计当前会话全部历史回复（包含早于 24 小时的消息，不含其他会话）；
  - **全部项目**：所有本地项目、所有会话与全部历史（含子代理会话）。
  三个范围都覆盖所有模型，且付费与免费使用额度分别统计。
- **模型分类**：DeepSeek 官方付费模型按 CNY 计费；免费模型归入「免费使用额度」单列 `¥0.00`；不在官方 DeepSeek 价表内的其他付费模型标记为「未计价」，不冒充 `¥0`，也不混入人民币合计。付费模型、免费模型、全部模型各自有独立缓存命中率。
- **只读**：通过桌面 GUI 的 `Server.RequestAsync` 读取本地 `/api/session` 与 `/api/session/{id}/message?type=assistant` 分页接口；按会话缓存，只在会话更新后重新拉取。不请求额外 capability，不需要 `server-rpc`/`network`。

## 安装

**环境要求**：OpenCode V2 插件环境（服务端插件使用 `Plugin.define` API），以及支持 GUI 插件 contract `1.22` 的 OpenCode Desktop（2.6.x）。

### 方式一：通过 OpenCode CLI 安装（推荐）

```bash
opencode plugin add github:BrzngZing/opencode-deepseek-pricing
```

如需跟随 `main` 分支自动更新：

```bash
opencode plugin add github:BrzngZing/opencode-deepseek-pricing#main
```

安装后在 OpenCode Desktop 的 **设置 → 扩展 → 插件** 中确认并重载 GUI 插件。本插件不申请任何 capability，加载后任意会话头部都会出现计费胶囊，点击即可打开独立面板。

### 方式二：手动克隆

```bash
git clone https://github.com/BrzngZing/opencode-deepseek-pricing.git \
  ~/.config/opencode/plugins/opencode-deepseek-pricing
```

Windows 默认目录为 `%USERPROFILE%\.config\opencode\plugins\opencode-deepseek-pricing`。OpenCode 会自动发现该目录下的插件；如果放在别处，请在 `opencode.json` 的 `plugins` 中加入对应路径。

### 方式三：使用本地目录

1. 将本目录放到 OpenCode 配置的插件目录，例如 `~/.config/opencode/plugins/opencode-deepseek-pricing`。
2. 在 `~/.config/opencode/opencode.json`（或 `opencode.jsonc`）的 `plugins` 数组中追加本地路径：

   ```json
   {
     "plugins": [
       "./plugins/opencode-deepseek-pricing"
     ]
   }
   ```

3. 重新加载 OpenCode 或重启桌面应用。首次加载 GUI 插件时桌面应用可能提示启用/确认。

> GUI 部分针对 OpenCode Desktop 的 GUI 插件 contract `1.22`（`gui/plugin.toml`）。旧版 Electron `.cjs` GUI 不受支持。

## 官方人民币价目

单位：**元 / 百万 tokens**；峰时单价 = 谷时单价 × 2。

| 模型 | 谷时 缓存命中 | 谷时 未命中输入 / 缓存写入 | 谷时 输出 | 峰时 缓存命中 | 峰时 未命中输入 / 缓存写入 | 峰时 输出 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| DeepSeek-V4.1-Flash | 0.02 | 1 | 4 | 0.04 | 2 | 8 |
| DeepSeek-V4-Pro | 0.15 | 4.5 | 13.5 | 0.3 | 9 | 27 |

模型别名（不区分大小写）：

- `DeepSeek-V4.1-Flash`（`deepseek-flash`）：`deepseek-flash`、`deepseek-v4.1-flash`、`deepseek-v4-flash`、`deepseek-v4-flash-vision-exp`、`deepseek-v4.1-flash-vision-exp`
- `DeepSeek-V4-Pro`（`deepseek-v4-pro`）：`deepseek-v4-pro`、`deepseek-v4.1-pro`、`deepseek-pro`

不在以上官方价目内的模型不会被猜测价格。

## 费用公式

对每条已完成的 assistant 消息，按其完成时间（`time.completed ?? time.created`）判断峰/谷，并计算：

```text
谷价基准费用 = [(未命中 input + cache.write) × 未命中价
               + cache.read × 缓存命中价
               + (output + reasoning) × 输出价] ÷ 1,000,000

实际估算费用 = 谷价基准费用 × (峰时 ? 2 : 1)
```

- `cache.write`（缓存写入）按「未命中输入」单价计费。
- OpenCode 的 `tokens.output` 不包含 `reasoning`；`reasoning` 计入输出费用且只计一次。
- 汇总中的「峰时加价」= 实际估算合计 − 全按谷价基线（所有消息都按谷价计费）；「峰时消息费用 / 谷时消息费用」分别汇总发生在峰时 / 谷时的消息实际费用。
- token 四桶互斥：未命中输入 `input`、缓存命中读 `cache.read`、缓存写入 `cache.write`、输出 `output + reasoning`。

### 峰谷时段规则

- 固定北京时间（UTC+8）。
- **峰时**：周一至周五（不含中国法定节假日）`09:00–12:00`、`14:00–18:00`（含起点，不含终点）。
- **谷时**：其余时段（工作日午休 `12:00–14:00`、夜间、工作日 09:00 前）、周末全天、法定节假日全天。
- 调休后周末上班的日子仍按「周末」视为谷时（与开源 DSH 插件一致，不解析调休上班日）。
- 每条消息按完成时间判定，跨时段的会话会分别计入峰时与谷时。

### 内置法定节假日

已内置 2026、2027 年中国法定节假日（来源：中国政府网国务院办公厅通知）：

- **2026（共 33 天）**：元旦 01-01~03；春节 02-15~23（9 天，含 02-22、02-23）；清明 04-04~06；劳动节 05-01~05；端午 06-19~21；中秋 09-25~27；国庆 10-01~07。
- **2027（共 29 天）**：元旦 01-01~03；春节 02-05~13；清明 04-03~05；劳动节 05-01~05；端午 06-09；中秋 09-15；国庆 10-01~07。
- 2028 年及以后未内置，按普通工作日（周一至周五峰时、周末谷时）处理。

> 注意：部分开源实现内置的 2026 春节表漏掉了 02-22、02-23；本插件使用官方通知的完整 9 天。

## 缓存命中率

```text
缓存命中率 = cache.read ÷ (input + cache.read + cache.write)
```

- 分母 `input + cache.read + cache.write` 为计费输入（缓存未命中输入 + 缓存命中读 + 缓存写入）。
- 无输入时显示 `—`。
- 展示规则：接近 100% 时自动提高小数位数（最多 4 位），只要存在未命中 token，就绝不显示为 `100%`；仅当命中数等于分母时才显示 `100%`。极小但非零的命中率显示 `<0.0001%`。

## 模型分类口径

| 类型 | 判定 | 付费合计 | 展示 |
| --- | --- | --- | --- |
| DeepSeek 付费 | 模型 ID 命中官方 DeepSeek 价目别名 | 计入 | 按峰谷价目计算人民币 |
| 免费使用额度（免费模型） | OpenCode 模型目录 `free === true`，或模型 ID 以 `-free` 结尾，或已确认的 `big-pickle` | 不计入（¥0） | 单列「免费额度」与 `¥0.00`；`-free` 对应的官方型号另显示不计费的参考值 |
| 未计价 | 其他不在官方 DeepSeek 价目内的模型 | 不计入 | 单列「未计价」，不显示成 ¥0 |

> 关于「免费额度」：本插件能识别的是**本地会话里使用免费模型产生的回复**（例如 `opencode/deepseek-v4.1-flash-free`、`opencode/big-pickle`）。如果 DeepSeek 官方账号有赠送余额（平台优先扣减赠送余额），OpenCode 本地 API 不提供其余额或历史扣减记录，本插件无法判断哪部分应付金额被赠送余额抵扣，因此付费金额仍按官方目录价估算，实际现金扣减以 DeepSeek 账单为准。

## 开发与测试

纯函数计价/时段/token 聚合逻辑在 `gui/pricing.ts`，无框架依赖，Unit tests 在 `test/pricing.test.mjs`。

```bash
node --test test/pricing.test.mjs
```

需要 Node.js 24+（运行测试时使用原生 TypeScript 类型擦除）。GUI 入口为 `gui/init.ts`，遵循 OpenCode Desktop Psychoscript 插件的 CommonJS 约定（`require("@opencode/plugin")`、`require("@opencode/ui")`、`require("./pricing.ts")`、`module.exports = plugin.defineWindow(...)`），由桌面端直接加载 `.ts`，无需编译；`gui/package.json` 仅声明 `commonjs` 供 Node 测试工具识别。`server.ts` 是只注册插件的 no-op 服务端入口。

已在 OpenCode Desktop 2.6.6（GUI contract 1.22）实测：会话头部胶囊显示当前峰/谷时段、倒计时、当前会话 24 小时内人民币金额与命中率，每秒刷新；点击后打开独立「DeepSeek 计费」侧栏面板，可在「24 小时内 / 当前会话 / 全部项目」间切换，付费使用与免费使用额度分列展示，费用拆分、token 四桶、缓存命中率、模型/项目/会话明细及官方价目表完整呈现；原生右上角 USD 与模型价格保持不变。

### 目录结构

```text
.
├── package.json
├── server.ts
├── gui/
│   ├── plugin.toml     # GUI contract 1.22 manifest
│   ├── package.json    # 声明 commonjs（供 Node 测试）
│   ├── init.ts         # 数据层 + 会话头部入口 + 独立面板（CommonJS）
│   └── pricing.ts      # 纯函数：价目、峰谷/节假日、命中率、聚合
├── test/
│   └── pricing.test.mjs
├── README.md
└── LICENSE
```

## 已知限制

- 本插件是**估算**：按官方价目与本地已落库 assistant 消息的 token 重算，最终扣费以 DeepSeek 官方账单为准；不含 DeepSeek 账号赠送余额抵扣、退款、异常重试计费差异等。免费模型使用量已单独分列，不进入付费合计。
- 「免费使用额度」指本地记录中使用免费模型的回复（如 `opencode/deepseek-v4.1-flash-free`），不是 DeepSeek 账户余额；赠送余额扣减情况需以 DeepSeek 控制台账单为准。
- 2028 年及以后的法定节假日未内置，暂时按普通工作日处理；可通过更新 `gui/pricing.ts` 中的 `HOLIDAY_RANGES` 补充。
- 只展示 DeepSeek 官方有人民币价目的付费模型金额；免费/未计价模型不进入付费合计。免费模型按官方价目给出的参考值不参与任何计费；未计价不会显示为 ¥0。
- 默认范围是「24 小时内」，以消息完成时间（`completed ?? created`）为截止依据；24 小时窗口随当前时间每秒滚动更新，更早的消息自动移出「24 小时内」，但仍计入「当前会话」与「全部项目」。「全部项目」会汇总本机所有项目与全部历史，金额会明显大于单个会话，请留意范围标签与提示。
- 原生右上角 USD 仍由 OpenCode 使用 models.dev 静态价显示，本插件不修改它；人民币金额与原生 USD 分开显示，不进行汇率换算。
- 数据源是当前连接 OpenCode server 的全部会话（GET `/api/session` 与 `/api/session/{id}/message?type=assistant` 分页）；不直接读取 SQLite，不修改任何会话/消息/cost。

## 参考

- DeepSeek 官方定价（中文）：<https://api-docs.deepseek.com/zh-cn/quick_start/pricing>
- 开源 DSH 插件 `liaimei/dsh-cost-breakdown`：峰谷时段、倒计时与费用拆分的参考实现
- DeepSeek Harness：四桶 token 互斥与缓存命中率精度处理思路
- 2026 年部分节假日安排（国务院办公厅）：<https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm>
- 2027 年部分节假日安排（国务院办公厅）：<https://www.gov.cn/zhengce/content/202611/content_7085101.htm>

## License

MIT © 2026 BrzngZing
