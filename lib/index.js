// @dawn/dsh-auto-evolve — DSH 自进化宿主插件（M3-a-1 / M3-a-2 / M3-a-4）
//
// 契约来源: evolution/CONTRACT.md §1 §2(安装后位于 <evolutionDir>/CONTRACT.md)
//
// 职责:
//   1) agent/turn-stopping —— 进程内按 turn 计数节流(everyTurns + cooldown + 日上限),
//      命中后 agent.session.deriveMessages() → 防御性归一化 → 写
//      <evolutionDir>/review/queue/<safeSessionId>-<turn>.json(先 .tmp 再 rename),
//      然后 detached spawn node bg-review.mjs --queue-file <file> --trigger plugin,
//      stdio:'ignore' + unref(),立刻返回,绝不阻塞会话。
//   2) agent/session-start —— 读 <evolutionDir>/drafts/*.md 里 frontmatter 带
//      status: draft 的草稿(最多 draftsInjectLimit 条),agent.inject 一段待审清单。
//   3) 心跳 —— apply 时与每次 turn-stopping 后写 <evolutionDir>/review/plugin-heartbeat.json,
//      作为"插件是否真的被加载"的证据。
//
// 约束:
//   - 纯 ESM,不静态 import 任何外部包(避免 pnpm file: 依赖解析问题)。只 import node: 内置模块。
//   - 不导出 Config(参考 @dawn/dsh-git-graphic): 配置用 apply(ctx, config) 手写默认值合并。
//   - 所有回调 try/catch,异常只 ctx.logger.warn + 心跳记 lastError,绝不抛出。

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerDashboardRoutes } from './dashboard.js'

/** cordis 插件标识(挂在 agent/turn-stopping 上的名字)。 */
const name = 'auto-evolve'
/** 不依赖任何服务;只用 ctx.logger 与事件。 */
const inject = []

const PLUGIN_ID = '@dawn/dsh-auto-evolve'
const SCHEMA_VERSION = 1

/** 单块截断上限(契约 §1)。 */
const MAX_TOOL_CALL_ARGS = 300
const MAX_TOOL_RESULT_CHARS = 800
/** 整份 transcript / 消息整体的字符预算(契约 §1)。 */
const MAX_TOTAL_CHARS = 60000
/** 嵌套块(如 tool-result.content)递归上限,防畸形数据爆栈。 */
const MAX_BLOCK_DEPTH = 4
/** 草稿 description 在注入文本里的截断长度。 */
const MAX_DRAFT_DESCRIPTION = 160
/** sessionId 进文件名前的最大长度。 */
const MAX_SEGMENT = 120

/**
 * 跨平台的默认 node 路径:优先环境变量 DSH_NODE_PATH;
 * Windows 且装了标准版 Node 时用它(避免复用宿主 Electron 进程),
 * 否则交给 PATH 解析(linux/mac 或自定义安装)。
 */
function defaultNodePath() {
  const fromEnv = process.env.DSH_NODE_PATH
  if (fromEnv) return fromEnv
  if (process.platform === 'win32') {
    const candidate = 'C:/Program Files/nodejs/node.exe'
    if (existsSync(candidate)) return candidate
  }
  return 'node'
}

const DEFAULTS = {
  enabled: true,
  /** 累计多少次工具调用触发一次审查（对齐 Hermes 的 _skill_nudge_interval=10）。 */
  nudgeInterval: 10,
  /** 兼容旧配置：按 turn 计数（已废弃，仅保留字段避免老配置报错）。 */
  everyTurns: 3,
  cooldownMinutes: 10,
  /** 每自然日最多触发次数。0 = 不限（2026-12-06 用户要求取消日上限）。 */
  dailyCap: 0,
  maxMessages: 120,
  evolutionDir: path.join(os.homedir(), '.dsh', 'evolution'),
  nodePath: defaultNodePath(),
  /** 空 = 自动:包内 `evolution/bg-review.mjs` → 否则 `<evolutionDir>/bg-review.mjs` */
  bgReviewScript: '',
  draftsInjectLimit: 5,
  /** 后台技能改写回执:同一条改写只提醒一次(bg-review 写 last-result.json 后下一次 assemble 注入) */
  patchNoticeEnabled: true,
  /** 回执去重高水位最多记多少条(防状态文件无限增长) */
  patchNoticeSeenLimit: 200,
  /**
   * 回执的「源会话独占期」(分钟)。期内只投源会话；超过后只允许同一规范化 cwd
   * 的会话兜底，绝不跨项目投递（对齐 Hermes 只回生它的会话）。
   */
  patchNoticeFallbackMinutes: 30,
  /** 回执的绝对保质期(小时)：从账本 ts 起算，过期直接跳过、不再注入（不占去重表名额）。 */
  patchNoticeExpireHours: 24,
  /**
   * 首次启用账本信号源时，是否补报历史积压(patch 账本里已有的旧改写)。
   * 默认 false:首次只做「静默初始化」——把现有历史记入去重表但不注入,
   * 之后只报新发生的改写。理由是实测积压可达 89 条,补报会连续刷屏十几轮,反而更烦。
   * 想看历史请开 true(或直接查进化看板)。
   */
  patchNoticeBacklog: false,
}

/** 读自身 package.json 的 version(失败退回常量),供心跳使用。 */
let VERSION = '0.1.0'
try {
  const pkgFile = fileURLToPath(new URL('../package.json', import.meta.url))
  const parsed = JSON.parse(readFileSync(pkgFile, 'utf8'))
  if (typeof parsed?.version === 'string' && parsed.version) VERSION = parsed.version
} catch {
  /* 打包/裁剪场景读不到 package.json 不影响功能 */
}

/** 本包根目录(安装后在 profile 的 node_modules 里),用来定位包里自带的审查链路。 */
const PACKAGE_ROOT = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
/** 包内自带的审查链路源码目录:`<pkg>/evolution`。 */
const BUNDLED_EVOLUTION_DIR = path.join(PACKAGE_ROOT, 'evolution')

/**
 * 审查器默认路径:优先用包里自带的那份(装完即用,免手动复制);
 * 包里没有(旧版本安装)才退回 `<evolutionDir>/bg-review.mjs`。
 */
function defaultBgReviewScript(evolutionDir) {
  const bundled = path.join(BUNDLED_EVOLUTION_DIR, 'bg-review.mjs')
  return existsSync(bundled) ? bundled : path.join(evolutionDir, 'bg-review.mjs')
}

/**
 * 技能使用遥测模块:优先用户目录里的副本(兼容已手工复制的旧安装),
 * 其次包里自带的;两者都没有时返回用户目录路径(加载失败会被吞掉,不影响主流程)。
 */
function defaultSkillUsageModule(evolutionDir) {
  const candidates = [
    path.join(evolutionDir, 'lib', 'skill-usage.mjs'),
    path.join(BUNDLED_EVOLUTION_DIR, 'lib', 'skill-usage.mjs'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

// ---------------------------------------------------------------------------
// 纯工具函数
// ---------------------------------------------------------------------------

function truncate(value, limit) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length > limit ? text.slice(0, limit) : text
}

function firstString(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return ''
}

/**
 * 项目归属用的 cwd 规范化：绝对路径、统一分隔符/大小写(Windows 不区分大小写)、
 * 去掉尾分隔符。只认会话自己记录的 cwd；读不到返回 ''，绝不拿 process.cwd() 冒充。
 */
function normalizeProjectCwd(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return ''
  let resolved
  try {
    resolved = path.resolve(raw)
  } catch {
    return ''
  }
  const root = path.parse(resolved).root
  while (resolved.length > root.length && /[\\/]$/.test(resolved)) resolved = resolved.slice(0, -1)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** 文件名安全化:保留 [A-Za-z0-9._-],其余折成 '_';防路径穿越与超长名字。 */
function sanitizeSegment(value) {
  const text = truncate(String(value ?? ''), MAX_SEGMENT)
  const safe = text.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
  return safe || 'session'
}

/** 本地日期 YYYY-MM-DD(日上限按本地日切)。 */
function localDayKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

function positiveInt(value, fallback, min = 1) {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num) || num < min) return fallback
  return Math.floor(num)
}

/** 手写默认值合并:不依赖 schemastery Config 校验(Config 导出是可选的)。 */
function resolveConfig(raw) {
  const src = raw !== null && typeof raw === 'object' ? raw : {}
  const evolutionDir = firstString(src.evolutionDir) || DEFAULTS.evolutionDir
  const cooldown = src.cooldownMinutes === undefined ? DEFAULTS.cooldownMinutes : Number(src.cooldownMinutes)
  return {
    enabled: src.enabled === undefined ? DEFAULTS.enabled : Boolean(src.enabled),
    nudgeInterval: positiveInt(src.nudgeInterval, DEFAULTS.nudgeInterval),
    everyTurns: positiveInt(src.everyTurns, DEFAULTS.everyTurns),
    cooldownMinutes: Number.isFinite(cooldown) && cooldown >= 0 ? cooldown : DEFAULTS.cooldownMinutes,
    dailyCap: positiveInt(src.dailyCap, DEFAULTS.dailyCap, 0),
    maxMessages: positiveInt(src.maxMessages, DEFAULTS.maxMessages),
    evolutionDir,
    nodePath: firstString(src.nodePath) || DEFAULTS.nodePath,
    bgReviewScript: firstString(src.bgReviewScript) || defaultBgReviewScript(evolutionDir),
    draftsInjectLimit: positiveInt(src.draftsInjectLimit, DEFAULTS.draftsInjectLimit),
    patchNoticeEnabled:
      src.patchNoticeEnabled === undefined ? DEFAULTS.patchNoticeEnabled : Boolean(src.patchNoticeEnabled),
    patchNoticeSeenLimit: positiveInt(src.patchNoticeSeenLimit, DEFAULTS.patchNoticeSeenLimit),
    // 旧名 patchNoticeOrphanMinutes 仍兼容：它现在表示「源会话独占宽限」，不再有跨项目孤儿兜底。
    patchNoticeFallbackMinutes: positiveInt(
      src.patchNoticeFallbackMinutes === undefined ? src.patchNoticeOrphanMinutes : src.patchNoticeFallbackMinutes,
      DEFAULTS.patchNoticeFallbackMinutes,
      0
    ),
    patchNoticeExpireHours: positiveInt(src.patchNoticeExpireHours, DEFAULTS.patchNoticeExpireHours, 0),
    patchNoticeBacklog: src.patchNoticeBacklog === undefined ? DEFAULTS.patchNoticeBacklog : Boolean(src.patchNoticeBacklog),
  }
}

function safeStringify(value) {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value ?? '')
  } catch {
    return ''
  }
}

/** 把 tool-result 的嵌套 content 拍平成文本(只取 text,未知块忽略)。 */
function flattenResultText(blocks, depth) {
  if (!Array.isArray(blocks) || depth > MAX_BLOCK_DEPTH) return ''
  const chunks = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text) chunks.push(block.text)
    else if (block.type === 'tool-result') {
      const nested = flattenResultText(block.content, depth + 1)
      if (nested) chunks.push(nested)
    }
  }
  return chunks.join('\n')
}

/**
 * 内容块归一化(契约 §1):text → kind=text;tool-call → kind=tool-call(name + args 截断 300);
 * tool-result → kind=tool-result(拍平后截断 800);reasoning/image/file/未知类型一律忽略。
 */
function normalizeBlocks(blocks, depth = 0) {
  const parts = []
  if (!Array.isArray(blocks) || depth > MAX_BLOCK_DEPTH) return parts
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    switch (block.type) {
      case 'text': {
        const text = typeof block.text === 'string' ? block.text : ''
        if (text) parts.push({ kind: 'text', text })
        break
      }
      case 'tool-call': {
        const callName = typeof block.name === 'string' ? block.name : ''
        const args = truncate(safeStringify(block.arguments), MAX_TOOL_CALL_ARGS)
        parts.push({ kind: 'tool-call', name: callName, args })
        break
      }
      case 'tool-result': {
        const text = truncate(flattenResultText(block.content, depth + 1), MAX_TOOL_RESULT_CHARS)
        if (text) parts.push({ kind: 'tool-result', text })
        break
      }
      default:
        // reasoning / image / file / 未知扩展块:忽略
        break
    }
  }
  return parts
}

function partChars(part) {
  if (part.kind === 'text') return part.text.length
  if (part.kind === 'tool-result') return part.text.length
  if (part.kind === 'tool-call') return part.name.length + 8 + part.args.length
  return 0
}

function messagesChars(messages) {
  let total = 0
  for (const message of messages) {
    for (const part of message.parts) total += partChars(part)
  }
  return total
}

/**
 * 消息归一化:只留 role=user/assistant,空消息丢弃;最多 maxMessages 条、总字符 ≤ 60000
 * (超预算从头丢,保留最近上下文)。
 */
function normalizeMessages(rawMessages, maxMessages) {
  const collected = []
  if (!Array.isArray(rawMessages)) return collected
  for (const raw of rawMessages) {
    if (!raw || typeof raw !== 'object') continue
    if (raw.role !== 'user' && raw.role !== 'assistant') continue
    // 只留"人说的话":宿主/插件注入的上下文一律不算用户原话,否则 review 会拿自己写的提醒来审
    const rawSourceKind = raw.source && typeof raw.source.kind === 'string' ? raw.source.kind : ''
    if (rawSourceKind.startsWith('plugin:')) continue
    if (rawSourceKind === 'runtime-context' || rawSourceKind === 'agent-instructions') continue
    if (rawSourceKind === 'skill-catalog' || rawSourceKind === 'time-context') continue
    const parts = normalizeBlocks(raw.content)
    if (parts.length === 0) continue
    collected.push({ role: raw.role, parts })
  }
  const kept = collected.length > maxMessages ? collected.slice(-maxMessages) : collected.slice()
  let total = messagesChars(kept)
  while (kept.length > 0 && total > MAX_TOTAL_CHARS) {
    const dropped = kept.shift()
    total -= messagesChars([dropped])
  }
  return kept
}

/** 渲染成 bg-review 可直接吃的纯文本 transcript(契约 §1 格式)。 */
function renderTranscript(messages, turn) {
  const lines = ['### turn ' + turn]
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.kind === 'tool-call') lines.push('[tool-call] ' + part.name + ' ' + part.args)
      else if (part.kind === 'tool-result') lines.push('[tool-result] ' + part.text)
      else lines.push('[' + message.role + '] ' + part.text)
    }
  }
  return lines.join('\n') + '\n'
}

/** 数一份消息数组里累计的 tool-call 块（Hermes 用 _iters_since_skill 计迭代，这里用同一口径）。 */
function countToolCalls(messages) {
  let n = 0
  if (!Array.isArray(messages)) return n
  for (const msg of messages) {
    const content = msg && msg.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && typeof block === 'object' && block.type === 'tool-call') n += 1
    }
  }
  return n
}

/** 原子写 JSON:先写同目录 .tmp,再 rename 覆盖(Windows 上 rename 会替换已存在文件)。 */
function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + randomUUID().slice(0, 8)
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  try {
    renameSync(tmp, file)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      /* 清理失败不影响主流程 */
    }
    throw error
  }
}

// ---------------------------------------------------------------------------
// 账本增量读取(后台改写回执的信号源)
// ---------------------------------------------------------------------------
//
// 为什么不用 review/last-result.json:那是个单槽文件,finalize() 每次都整体覆盖。
// 两次审查之间只要又跑了一次(哪怕结论是 skipped/error/promote),上一条 patch 就被永久盖掉,
// 回执永远发不出去(2026-11-27 实测:账本 94 次 patch,实际只投递 5 条,覆盖率 ~5%)。
// 改成读 ledger.jsonl 尾部增量后,每一条 patch 都能被独立看见,覆盖率接近 100%。

/** 账本尾部最多回看多少行(账本可能几十上百 KB,只读尾部足够且便宜)。 */
const LEDGER_TAIL_BYTES = 512 * 1024
/** 单次 assemble 最多合并注入多少条回执(防一次灌太多)。 */
const PATCH_NOTICE_MAX_PER_ASSEMBLE = 5

/** 读 ledger.jsonl 尾部并解析成对象数组(坏行静默跳过,绝不抛)。 */
function readLedgerTail(file) {
  let text = ''
  try {
    const st = statSync(file)
    const start = st.size > LEDGER_TAIL_BYTES ? st.size - LEDGER_TAIL_BYTES : 0
    const fd = openSync(file, 'r')
    try {
      const buf = Buffer.alloc(st.size - start)
      readSync(fd, buf, 0, buf.length, start)
      text = buf.toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return [] // 账本还不存在:正常,阶段 1 之前就是没有
  }
  const out = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    // 从中间截断时第一行可能是半条 JSON,解析失败自然跳过
    if (!line.startsWith('{')) continue
    try {
      const obj = JSON.parse(line)
      if (obj && typeof obj === 'object') out.push(obj)
    } catch {
      /* 坏行/半行:跳过 */
    }
  }
  return out
}

/**
 * 判断一条账本记录是否属于「后台改写(打磨)」——只有这类才发回执。
 *
 * 纳入:`action === 'patch' && actor === 'bg-review'`(后台审查改写已有技能)。
 * 排除:`promote`(转正)一律不发——主人 2026-11-27 明确要求,转正由主模型自己按
 * AGENTS.md 打 🐋 信号,后台再报一次会重复;
 * `create` 也不发(同理,主模型自行通报)。
 *
 * 另:主模型/手工/cron/curator 等非 bg-review 来源的 patch 一律不发,避免把维护动作
 * 当进化汇报（代码要与这条注释一致，不能只看 action）。
 */
function isPatchLedgerEntry(entry) {
  return entry.action === 'patch' && entry.actor === 'bg-review'
}

/** 从账本条目里取去重键:优先 newSha(同一次改写的强指纹),退回 id,再退回 ts+slug。 */
function ledgerEntryKey(entry) {
  const slug = firstString(entry.skill, entry.slug)
  if (!slug) return ''
  const sha = firstString(entry.newSha, entry.sha256)
  if (sha) return slug + '@' + sha
  if (entry.id) return slug + '@' + String(entry.id)
  if (entry.ts) return slug + '@' + String(entry.ts)
  return ''
}

/** 把账本条目转成回执条目(字段与旧 parsePatchResult 保持兼容)。 */
function ledgerEntryToNotice(entry) {
  const slug = firstString(entry.skill, entry.slug)
  if (!slug) return null
  const key = ledgerEntryKey(entry)
  if (!key) return null
  return {
    key,
    slug,
    confidence: Number.isFinite(Number(entry.confidence)) ? Number(entry.confidence) : null,
    edits: Number(entry.edits) || 0,
    at: firstString(entry.ts) || null,
    reason: firstString(entry.reason),
    session: firstString(entry.session),
    cwd: normalizeProjectCwd(firstString(entry.cwd)),
  }
}

// ---------------------------------------------------------------------------
// 后台技能打磨回执(bg-review 改写已有技能后的会话侧告知)
// ---------------------------------------------------------------------------
//
// 背景:新建/转正由主模型自己做,回复里按 AGENTS.md 打 🐋 信号,用户看得到;
// 但 bg-review 是独立进程写库,会话侧完全无感知 → 主人反馈「技能被改了没人告诉我」。
// 做法:读 <evolutionDir>/review/last-result.json(finalize 落盘,含 decision/skill/
// confidence/edits/sha256/at),decision==='patch' 时下一次 system-prompt/assemble
// 注入一条回执;去重键落 <evolutionDir>/review/patch-notice-seen.json,跨进程可见。

/** last-result.json 相对 evolutionDir 的路径。 */
function patchResultFile(evolutionDir) {
  return path.join(evolutionDir, 'review', 'last-result.json')
}

/** 回执去重状态文件(跨进程可见,插件重启后不重复提醒)。 */
function patchSeenFile(evolutionDir) {
  return path.join(evolutionDir, 'review', 'patch-notice-seen.json')
}

/** 单条回执的细节描述(改动处数 / 置信度)。 */
function patchNoticeDetail(entry) {
  const bits = []
  if (entry.edits > 0) bits.push('改动 ' + entry.edits + ' 处')
  if (entry.confidence !== null) bits.push('置信度 ' + entry.confidence.toFixed(2))
  return bits.length ? '（' + bits.join(' / ') + '）' : ''
}

/**
 * 回执注入文案(严格按任务卡给定句式,不写技能名/路径/触发词)。
 *
 * 支持一次带多条(源会话回执/同项目兜底回执):多条时只给**一个** 🔧 信号,把几件事并列成一句,
 * 因为 AGENTS.md 的硬信号规则是「一次进化一行」,刷多行会和主人的计数口径打架。
 */
function buildPatchNoticeText(entries) {
  const list = Array.isArray(entries) ? entries.filter(Boolean) : (entries ? [entries] : [])
  if (list.length === 0) return ''
  const one = list.length === 1
  const intro = one
    ? '【后台技能打磨回执】我刚把一个已有技能改写升级过：'
    : '【后台技能打磨回执】我刚把 ' + list.length + ' 处已有技能改写升级过：'
  const head =
    list.length === 1
      ? [intro + list[0].slug + patchNoticeDetail(list[0]) + '。']
      : [intro].concat(list.map((e, i) => '  ' + (i + 1) + ') ' + e.slug + patchNoticeDetail(e)))
  const lines = head.slice()
  lines.push('请在本轮回复末尾，单独起一行，用下面这句告知用户：')
  if (one) {
    lines.push('🔧 鲸鱼打磨 +1 —— 有门旧手艺我悄悄升级了一下：<一句话说明改进了哪>，主人以后用着应该更顺手喵。')
  } else {
    lines.push(
      '🔧 鲸鱼打磨 +1 —— 有几门旧手艺我悄悄升级了一下：<一句话概括这几处改动了哪一类事>，主人以后用着应该更顺手喵。'
    )
    lines.push('（多处合报一行，不要分开多行，避免计数重复。）')
  }
  lines.push('规则：不写技能名/路径/具体触发词；只讲「哪一类事」；就一行；前面不铺垫、后面不解释。')
  return lines.join('\n')
}

/** 取 frontmatter(首个 --- 块)。 */
function matchFrontmatter(text) {
  const matched = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  return matched ? matched[1] : null
}

/**
 * 是否是子代理/委派会话(SessionHeader.origin === 'subagent' 或 delegationDepth > 0)。
 * 子代理会话要完全静默:
 *   - 每起一个子代理都会触发 session-start,注入草稿清单纯属噪音 + 白烧 token;
 *   - 子代理的 turn 若算进 turnsSeen,会把"每 N 轮"的节奏随委派次数放大,并对同一份历史重复发起 review。
 * 读不到 header(或字段缺失)一律 false:宁可照常触发,也不静默失效。
 */
function isSubagentSession(agent) {
  const header = agent?.session?.header
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  return false
}

// ---------------------------------------------------------------------------
// 草稿提醒:用「运行时上下文快照」投递,不再伪造用户消息
// ---------------------------------------------------------------------------
//
// 历史教训(v0.1.0~0.1.3):
//   ① 用 agent.inject 造 role:'user' 消息时,source.kind 写成 v3 老包装 {kind:'plugin'} 会被
//      会话格式 v4 拒绝(SessionFormatError),并在落盘阶段废掉整轮 → IM 渠道表现为「失联」;
//   ② 就算 kind 修对,它依然是「用户说的话」:模型当新请求去做长任务,review 导出也可能把它
//      当成用户原话(自己审自己)。
// 现在的做法(参照 @furongjun1999/dsh-memory 的 auto-recall):挂 system-prompt/assemble
// waterfall,往 assembly.contexts 里 push 一段带 name 的文本 → 宿主把它渲染成
// 「运行时上下文快照」,与角色无关、不冒充用户,也不参与「用户是否发过消息」的判定。

/** 断掉 {{...}} 插值:宿主对 context 文本做严格模板插值,裸 {{ 会让整轮请求失败。 */
function escapePromptBraces(text) {
  return String(text).replace(/\{\{/g, '{\u200B{')
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

function apply(ctx, config) {
  const cfg = resolveConfig(config)
  const log = (message) => {
    try {
      ctx?.logger?.warn?.('auto-evolve: ' + message)
    } catch {
      /* logger 不可用也不能抛 */
    }
  }

  // ---- 进程内状态(整个插件生命周期,不落盘;心跳是它的对外投影) ----
  let turnsSeen = 0
  const startedAt = new Date().toISOString()
  let lastTurnAt = null
  /** 距上次审查累计的工具调用数（Hermes 的 _iters_since_skill 等价物）。 */
  let itersSinceReview = 0
  /** 会话累计工具调用数（用来算每轮增量：本轮总数 - 上次总数）。 */
  let itersTotal = 0
  /**
   * 每个会话上次看到的工具调用累计数（key = sessionId）。
   * 必须按会话隔离：用全局单变量做高水位时，某会话把水位顶到 193 后，
   * 新会话的 callsNow 从 0 涨永远追不上，delta 恒 0 → 一次审查都不触发。
   */
  const toolCallCounts = new Map()
  /** 每个会话已扫描过的消息条数（技能使用遥测只统计新增部分，同样必须按会话隔离） */
  const scannedMessages = new Map()
  /**
   * 每个会话本轮收到的 PTC 技能子调用事件（run_code 程序里 tools.skill(...)）。
   * 宿主不会把它们折进 deriveMessages() 的 tool-call 块，只能从 session/event 收；
   * turn-stopping 时与消息里的顶层 skill 调用合并去重后 bump use_count。
   */
  const pendingPtcSkillCalls = new Map()
  /** 会话状态表上限：长进程里防止会话无限堆积，超限时丢最早的一半（每会话仅两个整数，开销可忽略） */
  const SESSION_STATE_LIMIT = 500

  function rememberSessionState(map, key, value) {
    map.set(key, value)
    if (map.size > SESSION_STATE_LIMIT) {
      const drop = Math.ceil(map.size / 2)
      let i = 0
      for (const oldKey of map.keys()) {
        if (i >= drop) break
        map.delete(oldKey)
        i += 1
      }
    }
  }
  let lastQueueFile = null
  let lastError = null
  let lastTriggerAt = 0
  let dayKey = localDayKey()
  let dayCount = 0
  const queuedTurns = new Set()

  // ---- 观测状态:心跳是排查"草稿提醒有没有送到"的唯一线索 ----
  let lastSessionStartAt = null
  let lastSessionStartSource = null
  /** 草稿提醒推入运行时上下文快照的次数(每步都会 push,内容不变时宿主不会重复落盘) */
  let noticePushes = 0
  let lastNoticeAt = null
  /** 'system-prompt' | null */
  let lastNoticeTrigger = null
  let preStepChecks = 0
  /** 打磨回执注入观测:注入次数 / 最近一次回执键 / 最近一次注入时间 */
  let patchNoticePushes = 0
  let lastPatchNoticeKey = null
  let lastPatchNoticeAt = null

  const reviewDir = path.join(cfg.evolutionDir, 'review')
  const queueDir = path.join(reviewDir, 'queue')
  const draftsDir = path.join(cfg.evolutionDir, 'drafts')
  const heartbeatFile = path.join(reviewDir, 'plugin-heartbeat.json')
  // patchResultPath 不再读取:回执信号源已从 last-result.json 单槽改为 ledger.jsonl 增量。
  // 保留 patchResultFile() 定义仅为兼容看板/外部脚本的引用路径字符串。
  const patchSeenPath = patchSeenFile(cfg.evolutionDir)
  /** 演进账本:回执的真实信号源(只追加,不会被后续审查覆盖)。 */
  const ledgerFile = path.join(cfg.evolutionDir, 'ledger.jsonl')

  /** 动态加载 evolution/lib/skill-usage.mjs（插件在 node_modules 里，不能静态 import 用户目录）。 */
  let usageModulePromise = null
  function loadUsageModule() {
    if (!usageModulePromise) {
      try {
        const file = defaultSkillUsageModule(cfg.evolutionDir)
        usageModulePromise = import(pathToFileURL(file).href).catch(() => null)
      } catch {
        usageModulePromise = Promise.resolve(null)
      }
    }
    return usageModulePromise
  }

  function recordError(stage, error) {
    const detail = String((error && (error.message || error)) ?? error)
    lastError = stage + ': ' + detail
    log(lastError)
  }

  /** 心跳:重启后验证"插件确实加载、turn 确实在涨、最近一次错误"的唯一依据。 */
  function writeHeartbeat() {
    try {
      writeJsonAtomic(heartbeatFile, {
        plugin: PLUGIN_ID,
        version: VERSION,
        pid: process.pid,
        startedAt,
        lastTurnAt,
        turnsSeen,
        itersSinceReview,
        itersTotal,
        nudgeInterval: cfg.nudgeInterval,
        /** 实际使用的审查器路径(排查"审查为什么没跑"的第一现场)。 */
        bgReviewScript: cfg.bgReviewScript,
        lastQueueFile,
        lastError,
        // 观测字段:排查"草稿提醒有没有送到"的关键证据
        lastSessionStartAt,
        lastSessionStartSource,
        noticePushes,
        lastNoticeAt,
        lastNoticeTrigger,
        preStepChecks,
        // 观测字段:排查「后台改写回执有没有送到」的关键证据
        patchNoticePushes,
        lastPatchNoticeKey,
        lastPatchNoticeAt,
      })
    } catch (error) {
      log('写心跳失败: ' + String((error && (error.message || error)) ?? error))
    }
  }

  // 可选清理钩子:本插件没有需要释放的资源,但保留合法的 effect 注册点。
  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => () => {}, 'auto-evolve: cleanup')
    } catch (error) {
      recordError('effect 注册失败', error)
    }
  }

  writeHeartbeat()

  // ---------------- 节流 ----------------

  function shouldTrigger() {
    // 对齐 Hermes：累计工具调用数达标才审，不是按对话轮数
    if (itersSinceReview < cfg.nudgeInterval) return false
    const now = Date.now()
    if (lastTriggerAt !== 0 && now - lastTriggerAt < cfg.cooldownMinutes * 60000) return false
    const today = localDayKey()
    if (today !== dayKey) {
      dayKey = today
      dayCount = 0
    }
    // dailyCap === 0 表示不限次数（用户 2026-12-06 要求取消日上限）
    if (cfg.dailyCap === 0) return true
    return dayCount < cfg.dailyCap
  }

  // ---------------- 会话读取 ----------------

  function readSessionId(agent) {
    return firstString(
      agent?.session?.header?.id,
      agent?.session?.id,
      agent?.id,
      'unknown-session'
    ) || 'unknown-session'
  }

  /** assemble 阶段取当前会话 id(与 readSessionId 同口径);读不到返回空串,便于按「无定向」处理。 */
  function getCurrentSessionId(agent) {
    const id = readSessionId(agent)
    return id === 'unknown-session' ? '' : id
  }

  function readCwd(agent) {
    return firstString(agent?.session?.header?.cwd, agent?.session?.cwd, process.cwd()) || process.cwd()
  }

  /** 当前会话自己声明的项目 cwd(规范化)；读不到返回空串，不拿 process.cwd() 冒充。 */
  function getCurrentProjectCwd(agent) {
    return normalizeProjectCwd(firstString(agent?.session?.header?.cwd, agent?.session?.cwd))
  }

  function readMessages(agent) {
    const session = agent?.session
    if (!session) throw new Error('agent.session 不可用')
    if (typeof session.deriveMessages !== 'function') throw new Error('agent.session.deriveMessages 不可用')
    const messages = session.deriveMessages()
    if (!Array.isArray(messages)) throw new Error('deriveMessages() 未返回数组')
    return messages
  }

  // ---------------- 拉起 bg-review ----------------

  function spawnReview(queueFile) {
    try {
      const child = spawn(cfg.nodePath, [cfg.bgReviewScript, '--queue-file', queueFile, '--trigger', 'plugin'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      // 异步 ENOENT 等错误必须有监听者,否则会以未捕获的 'error' 事件掀翻主进程。
      child.on('error', (error) => {
        recordError('拉起 bg-review 失败', error)
      })
      child.unref()
    } catch (error) {
      recordError('拉起 bg-review 失败', error)
    }
  }

  // ---------------- 队列文件 ----------------

  async function queueAndSpawn(agent, turn, preloadedMessages) {
    const turnNo = Number.isFinite(Number(turn)) ? Math.trunc(Number(turn)) : 0
    const sessionId = readSessionId(agent)
    const dedupeKey = sessionId + '#' + turnNo
    if (queuedTurns.has(dedupeKey)) return false

    let messages = preloadedMessages
    if (!messages) {
      const rawMessages = readMessages(agent)
      messages = normalizeMessages(rawMessages, cfg.maxMessages)
    }
    if (messages.length === 0) {
      log('本轮没有可导出的 user/assistant 消息,跳过 review')
      return false
    }
    const transcript = renderTranscript(messages, turnNo)
    const queueFile = path.join(queueDir, sanitizeSegment(sessionId) + '-' + turnNo + '.json')

    writeJsonAtomic(queueFile, {
      schema: SCHEMA_VERSION,
      producer: 'dsh-auto-evolve',
      sessionId,
      turn: turnNo,
      cwd: readCwd(agent),
      createdAt: new Date().toISOString(),
      messageCount: messages.length,
      messages,
      transcript,
    })

    queuedTurns.add(dedupeKey)
    lastQueueFile = queueFile
    lastTriggerAt = Date.now()
    dayCount += 1
    itersSinceReview = 0
    spawnReview(queueFile)
    return true
  }

  // ---------------- 事件:turn-stopping ----------------

  ctx.on('agent/turn-stopping', async (payload) => {
    const { agent, turn } = payload ?? {}
    // 子代理会话完全静默:不累加 turnsSeen、不写心跳、不排 review(见 isSubagentSession 注释)。
    if (isSubagentSession(agent)) return
    turnsSeen += 1
    lastTurnAt = new Date().toISOString()
    try {
      if (cfg.enabled) {
        // 本轮新增工具调用 = 当前累计数 - 上次累计数（会话裁剪时 delta 记 0，不回退）
        let messages = null
        try {
          const sessionId = readSessionId(agent)
          const raw = readMessages(agent)
          const callsNow = countToolCalls(raw)
          // 增量按会话隔离：每个会话从自己的上次值起算，不被别的会话的高水位卡死。
          // 这里不取 max：会话被裁剪导致 callsNow 回落时跟随回落才能继续出增量（取 max 会让该会话永久 delta=0）。
          const prevCalls = toolCallCounts.get(sessionId) ?? 0
          const delta = Math.max(0, callsNow - prevCalls)
          if (delta > 0) {
            itersSinceReview += delta
            itersTotal += delta
          }
          rememberSessionState(toolCallCounts, sessionId, callsNow)
          messages = normalizeMessages(raw, cfg.maxMessages)

          // 技能使用遥测：只扫本轮新增消息，记一次 use_count（对齐 Hermes 的 bump_use）
          try {
            const prevScanned = scannedMessages.get(sessionId) ?? 0
            const fresh = raw.length >= prevScanned ? raw.slice(prevScanned) : raw
            rememberSessionState(scannedMessages, sessionId, raw.length)
            const pendingPtc = pendingPtcSkillCalls.get(sessionId) || []
            pendingPtcSkillCalls.delete(sessionId)
            if (fresh.length || pendingPtc.length) {
              const usageMod = await loadUsageModule()
              if (usageMod && typeof usageMod.extractSkillCalls === 'function') {
                const slugs = new Set(usageMod.extractSkillCalls(fresh))
                // PTC 子调用(run_code 里的 tools.skill(...))只在 tool/ptc-dispatch-start 事件里，
                // deriveMessages() 故意忽略它；与消息里找到的顶层 skill 调用合并去重。
                if (typeof usageMod.extractPtcSkillCalls === 'function') {
                  for (const slug of usageMod.extractPtcSkillCalls(pendingPtc)) slugs.add(slug)
                }
                for (const slug of slugs) usageMod.bumpUse(cfg.evolutionDir, slug)
              }
            }
          } catch { /* 遥测失败绝不影响主流程 */ }
        } catch (error) {
          recordError('统计工具迭代失败', error)
        }
        if (shouldTrigger()) await queueAndSpawn(agent, turn, messages)
      }
    } catch (error) {
      recordError('turn-stopping 处理失败', error)
    } finally {
      writeHeartbeat()
    }
  })

  // ---------------- 事件:session-start(注入待审草稿) ----------------

  function readDrafts() {
    let entries
    try {
      entries = readdirSync(draftsDir, { withFileTypes: true })
    } catch {
      return [] // 没有 drafts 目录就是没草稿,正常情况
    }
    const drafts = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
      try {
        const text = readFileSync(path.join(draftsDir, entry.name), 'utf8').slice(0, 8000)
        const frontmatter = matchFrontmatter(text)
        if (!frontmatter) continue
        if (!/^status:\s*["']?draft["']?\s*$/im.test(frontmatter)) continue
        const description = truncate(
          (frontmatter.match(/^description:\s*(.+)$/m)?.[1] ?? '').trim(),
          MAX_DRAFT_DESCRIPTION
        )
        drafts.push({ file: entry.name, description })
      } catch {
        /* 单份草稿读失败跳过 */
      }
    }
    drafts.sort((a, b) => a.file.localeCompare(b.file))
    return drafts
  }

  /** 草稿待审清单文案:session-start 与 pre-step 兜底共用同一份。 */
  function buildDraftNoticeText(drafts) {
    const listed = drafts.slice(0, cfg.draftsInjectLimit)
    const lines = ['【后台沉淀草稿待审】共 ' + drafts.length + ' 条（' + draftsDir + '）：']
    for (const draft of listed) {
      lines.push('- ' + draft.file + (draft.description ? ': ' + draft.description : '（无 description）'))
    }
    if (drafts.length > listed.length) {
      lines.push('- ……另有 ' + (drafts.length - listed.length) + ' 条未列出，可自行查看目录')
    }
    lines.push('')
    lines.push(
      '处理：逐条读草稿——有价值 → 按 self-evolution 流程转正到 ~/.dsh/skills/<slug>/SKILL.md 并在 ledger.jsonl 记账；' +
        '无价值 → 删除草稿。已经处理过的草稿忽略本条即可。'
    )
    return lines.join('\n')
  }

  // ---------------- 后台技能打磨回执 ----------------

  /** 读去重状态(文件坏了当空表,绝不因为状态文件残破就漏报或崩掉)。 */
  function readPatchSeen() {
    try {
      const parsed = JSON.parse(readFileSync(patchSeenPath, 'utf8'))
      const seen = parsed && Array.isArray(parsed.seen) ? parsed.seen : []
      return seen.filter((k) => typeof k === 'string' && k)
    } catch {
      return []
    }
  }

  /** 记一条去重键(保留最近 patchNoticeSeenLimit 条,文件原子写)。 */
  function rememberPatchSeen(seen, key) {
    const next = seen.filter((k) => k !== key)
    next.push(key)
    const capped = next.length > cfg.patchNoticeSeenLimit ? next.slice(next.length - cfg.patchNoticeSeenLimit) : next
    try {
      writeJsonAtomic(patchSeenPath, { version: 1, updatedAt: new Date().toISOString(), seen: capped })
    } catch (error) {
      recordError('写打磨回执去重状态失败', error)
    }
    return capped
  }

  /**
   * 取「还没报过」的打磨回执。
   *
   * 信号源:evolution/ledger.jsonl 尾部增量,而不是 review/last-result.json 单槽文件。
   *  - last-result.json 每次 finalize() 整体覆盖,两条审查之间夹一次 skipped/error/promote
   *    就会把上一条 patch 永久盖掉(实测覆盖率仅 ~5%)。
   *  - ledger 是**只追加**的,每条 patch 都有自己的 id/newSha,不会被后来的结果抹掉。
   *
   * 认门规则(对齐 Hermes:谁生的回执回谁那儿,不往公共池乱投):
   *  - 源会话优先:同一 session 的回执,在保质期内即便过了宽限期回来仍可领自己的
   *    (除非已被同项目兜底先领走);
   *  - 同项目兜底:别的会话只有过了 patchNoticeFallbackMinutes 独占期,且规范化 cwd
   *    完全相同,才能领;绝不按时间把回执变成谁都能领的孤儿;
   *  - 绝对保质期:从账本 ts 起超过 patchNoticeExpireHours 就直接跳过、永不注入;
   *  - session 为空 = 无法归属,直接作废;只有 session 没有 cwd = 只认源会话,不参与兜底。
   *
   * 返回数组(可能多条),元素 { key, slug, confidence, edits, at, reason, session, cwd }。
   * 每条 key 在返回前就已落去重表,同一进程内并发/重入都不会重复注入。
   */
  function takePendingPatchNotices(currentSessionId, currentProjectCwd) {
    if (!cfg.patchNoticeEnabled) return []
    const entries = readLedgerTail(ledgerFile)
    if (entries.length === 0) return []

    // ---- 静默初始化(防刷屏) ----
    // 从 last-result.json 单槽源切到账本源时,账本里可能积压了大量历史 patch
    // (实测 89 条)。如果一次性全报,会连续刷十几轮 🔧,比不报更烦人。
    // 所以首次运行(patchNoticeBacklog=false 且去重表为空)只把历史记进去重表、
    // 不注入任何内容;之后只报新发生的改写。
    let seen = readPatchSeen()
    if (!cfg.patchNoticeBacklog && seen.length === 0) {
      const historical = entries
        .filter(isPatchLedgerEntry)
        .map(ledgerEntryToNotice)
        .filter(Boolean)
      let seeded = seen
      for (const notice of historical) seeded = rememberPatchSeen(seeded, notice.key)
      if (seeded.length > 0) {
        log('patch-notice 静默初始化:把 ' + seeded.length + ' 条历史改写记入去重表(不注入,防刷屏)')
      }
      return []
    }

    const seenSet = new Set(seen)
    const now = Date.now()
    const graceMs = cfg.patchNoticeFallbackMinutes * 60000
    const expireMs = cfg.patchNoticeExpireHours * 3600000
    const mine = []
    const fallback = []
    const candidateKeys = new Set()

    for (const entry of entries) {
      if (!isPatchLedgerEntry(entry)) continue
      const notice = ledgerEntryToNotice(entry)
      if (!notice || seenSet.has(notice.key) || candidateKeys.has(notice.key)) continue
      const ts = notice.at ? Date.parse(notice.at) : NaN
      const age = Number.isFinite(ts) ? now - ts : Infinity
      // 过期或无法归属的回执直接跳过,绝不投给任何人。过期靠时间判定即可,不占用去重表名额
      // (去重表是上限几个百条的滚动窗口,写进大量过期键会把刚投递的新键挤出去)。
      if (age > expireMs || !notice.session) continue
      if (notice.session === currentSessionId) {
        candidateKeys.add(notice.key)
        mine.push(notice)
        continue
      }
      // 别的会话:只有过了独占期、且规范化 cwd 完全相同的同项目会话才能兜底。
      if (age < graceMs) continue
      if (!currentProjectCwd || !notice.cwd || notice.cwd !== currentProjectCwd) continue
      candidateKeys.add(notice.key)
      fallback.push(notice)
    }
    // 源会话的优先;同项目兜底按时间正序补位(老的先报,别让新回执把老的挤掉)
    fallback.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
    const picked = mine.concat(fallback).slice(0, PATCH_NOTICE_MAX_PER_ASSEMBLE)
    if (picked.length === 0) return []
    // 先落去重再返回:并发/重入都不会重复注入
    let next = seen
    for (const notice of picked) next = rememberPatchSeen(next, notice.key)
    return picked
  }

  // ---------------- 事件:session/event(只收 PTC 的子调用技能遥测) ----------------
  //
  // DSH 的 run_code 程序内调用 tools.skill(...) 走 PTC 调度：宿主在 log-only 的
  // tool/ptc-dispatch-start / tool/ptc-dispatch 事件里记录它，deriveMessages() 故意忽略。
  // 所以 turn-stopping 里的 extractSkillCalls() 永远看不到这些主动调用(看板触发次数不涨)。
  // 这里只收 start(每次调用恰好一条；settle 的 tool/ptc-dispatch 不看，避免双计)，
  // 按会话暂存到 turn-stopping 再并入 use_count。普通顶层 skill tool-call 仍走旧路径。
  // { global: true }: 会话事件按 scope 过滤，显式声明收所有主会话(子代理在上面自行跳过)。
  ctx.on('session/event', (session, event) => {
    try {
      if (!cfg.enabled || !event || event.type !== 'tool/ptc-dispatch-start') return
      const data = event.data
      if (!data || (data.name !== 'skill' && data.name !== 'skill_view')) return
      if (isSubagentSession({ session })) return
      const sessionId = readSessionId({ session })
      let pending = pendingPtcSkillCalls.get(sessionId)
      if (!pending) {
        pending = []
        rememberSessionState(pendingPtcSkillCalls, sessionId, pending)
      }
      pending.push({ type: event.type, data: { name: data.name, arguments: data.arguments } })
    } catch { /* 遥测失败绝不影响主流程 */ }
  }, { global: true })

  // ---------------- 事件:session-start(只留观测,不再注入) ----------------
  ctx.on('agent/session-start', async (payload) => {
    const { agent, source } = payload ?? {}
    if (isSubagentSession(agent)) return
    // 留证据:实测 DSH 重启恢复旧会话时这个事件可能早于插件 apply(监听器错过),心跳是唯一线索。
    lastSessionStartAt = new Date().toISOString()
    lastSessionStartSource = typeof source === 'string' && source ? source : null
    writeHeartbeat()
  })

  // ---------------- 事件:system-prompt/assemble(草稿提醒的唯一投递口) ----------------
  //
  // 宿主每步组装 system prompt 都会走这个 waterfall。把提醒 push 进 assembly.contexts,
  // 宿主会渲染成一段「运行时上下文快照」——不是用户消息,也不冒充用户说话。要点:
  //   · 每步都要 push:内容不变时渲染文本相同,宿主不会重复落盘;跳过反而会多落一份「没有本块」的快照;
  //   · 子代理会话完全跳过(每次起子代理都塞一遍纯属噪音 + 烧 token);
  //   · 任何异常都吞掉并 return next(),绝不能打断模型请求;
  //   · 文本必须打断 {{...}},否则宿主模板插值会直接抛错、整轮失败。
  ctx.on('system-prompt/assemble', async (assembly, hostCtx, next) => {
    try {
      const agent = hostCtx?.agent
      if (!isSubagentSession(agent)) {
        const drafts = readDrafts()
        if (drafts.length > 0 && assembly && Array.isArray(assembly.contexts)) {
          assembly.contexts.push({
            name: 'auto-evolve:draft-notice',
            text: escapePromptBraces(buildDraftNoticeText(drafts)),
          })
          noticePushes += 1
          lastNoticeAt = new Date().toISOString()
          lastNoticeTrigger = 'system-prompt'
        }
        // 后台改写回执:信号源是 ledger.jsonl 增量(只追加,不会被后来的审查覆盖),
        // 同一条改写只投递一次(去重键落 evolutionDir/review/patch-notice-seen.json)。
        // 一次可能带出多条回执(源会话优先,同项目兜底),合并成一段注入,不刷屏。
        if (assembly && Array.isArray(assembly.contexts)) {
          const patchNotices = takePendingPatchNotices(getCurrentSessionId(agent), getCurrentProjectCwd(agent))
          if (patchNotices.length > 0) {
            assembly.contexts.push({
              name: 'auto-evolve:patch-notice',
              text: escapePromptBraces(buildPatchNoticeText(patchNotices)),
            })
            patchNoticePushes += patchNotices.length
            lastPatchNoticeKey = patchNotices[patchNotices.length - 1].key
            lastPatchNoticeAt = new Date().toISOString()
          }
        }
      }
    } catch (error) {
      recordError('草稿提醒注入失败', error)
    } finally {
      writeHeartbeat()
    }
    return next()
  })

  // ---------------- 事件:pre-step(仅观测心跳,不改动任何东西) ----------------
  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent } = payload ?? {}
    if (isSubagentSession(agent)) return next()
    preStepChecks += 1
    return next()
  })

  // ---------------- 进化看板:HTTP 路由(webServer 软依赖,headless 自动跳过) ----------------
  // 用 ctx.inject 延迟注入:插件只依赖 timer 时会比 webServer 更早激活,apply 期直接
  // ctx.get('webServer') 在 strict 模式下可能拿到 undefined;延迟注入可避免静默早退。
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(
        ['webServer'],
        (sctx) =>
          registerDashboardRoutes(sctx, {
            evolutionDir: cfg.evolutionDir,
            log,
          }),
        'auto-evolve: 进化看板路由',
      )
    } catch (error) {
      log('进化看板挂载失败: ' + String((error && error.message) || error))
    }
  }

  // ---------------- 设置命名空间:审查思考强度(DSH 桌面端「插件配置」卡片) ----------------
  // 延迟异步注册:设置服务或 schemastery 不可用时静默跳过,审查链路仍按默认 high 工作。
  registerSettings(ctx, log)
}

/**
 * 在 DSH 的插件配置界面注册本插件的设置命名空间 `auto-evolve`。
 * 桌面端会把同名的卡片(见 lib/client.js)挂进「设置 → 插件 → 插件配置」页。
 * @param {object} ctx 宿主插件上下文
 * @param {(message: string) => void} log 诊断日志
 */
async function registerSettings(ctx, log, attempt = 0) {
  try {
    if (!ctx || typeof ctx.settings?.register !== 'function') {
      // 设置服务还没上线（插件加载顺序靠前）：最多重试 ~3 秒，绝不无限重试
      if (attempt < 6) {
        const timer = setTimeout(() => { void registerSettings(ctx, log, attempt + 1) }, 500)
        if (typeof timer?.unref === 'function') timer.unref()
      }
      return
    }
    const loaded = await import('@deepseek-ai/schemastery')
    const Schema = loaded.default
    if (!Schema || typeof Schema.object !== 'function') return
    const schema = Schema.object({
      /** 后台审查的思考强度;high 为默认,off 表示不发送该参数。 */
      reviewReasoningEffort: Schema.union(['off', 'low', 'medium', 'high', 'max']).default('high'),
    })
    ctx.settings.register('auto-evolve', schema, { base: {} })
  } catch (error) {
    try {
      log('设置卡片注册跳过: ' + String((error && error.message) || error))
    } catch {
      /* ignore */
    }
  }
}

export { name, inject, apply }
