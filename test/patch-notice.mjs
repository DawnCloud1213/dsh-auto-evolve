// @dawn/dsh-auto-evolve 后台改写回执:账本增量信号源 + 会话定向 + 去重
//
// 2026-11-27 重写:信号源从 review/last-result.json(单槽,会被后续审查覆盖)
// 改为 evolution/ledger.jsonl 的只追加增量。旧版本实测覆盖率仅 ~5%(94 次 patch 只报 5 条)。
//
// 运行: node test/patch-notice.mjs
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const mod = await import(new URL('../lib/index.js', import.meta.url).href)

const root = mkdtempSync(path.join(tmpdir(), 'dsh-patch-notice-'))
try {
  const evolutionDir = path.join(root, 'evolution')
  const reviewDir = path.join(evolutionDir, 'review')
  const ledgerFile = path.join(evolutionDir, 'ledger.jsonl')
  const seenFile = path.join(reviewDir, 'patch-notice-seen.json')
  mkdirSync(reviewDir, { recursive: true })

  /** 装一份最小 ctx,收集 system-prompt/assemble 监听器。 */
  function makeCtx() {
    const handlers = new Map()
    const ctx = {
      logger: { warn: () => {} },
      on(event, fn) {
        handlers.set(event, fn)
        return () => {}
      },
      effect(fn) {
        try { fn() } catch { /* ignore */ }
      },
    }
    return { ctx, handlers }
  }

  /** 跑一次 assemble,返回 push 进 contexts 的条目。 */
  async function assembleOnce(handlers, agent) {
    const handler = handlers.get('system-prompt/assemble')
    assert.ok(handler, '应注册 system-prompt/assemble')
    const assembly = { contexts: [] }
    let nextCalled = 0
    await handler(assembly, { agent }, () => { nextCalled += 1 })
    assert.equal(nextCalled, 1, 'assemble 必须调用 next()')
    return assembly.contexts
  }

  const notices = (contexts) => contexts.filter((c) => c.name === 'auto-evolve:patch-notice')
  const agent = { session: { header: { id: 'sess-main', cwd: root } } }

  /** 往账本追加一条记录。 */
  function addLedger(entry) {
    appendFileSync(ledgerFile, JSON.stringify(entry) + '\n', 'utf8')
  }
  function patchEntry(over) {
    return Object.assign({
      id: 'id-' + Math.random().toString(36).slice(2, 10),
      ts: new Date().toISOString(),
      actor: 'bg-review',
      action: 'patch',
      skill: 'demo-skill',
      edits: 3,
      newSha: 'sha-' + Math.random().toString(36).slice(2, 10),
      confidence: 0.87,
      reason: '把踩坑结论并进技能',
      session: 'sess-main',
    }, over || {})
  }
  function reset() {
    rmSync(ledgerFile, { force: true })
    rmSync(seenFile, { force: true })
  }

  // ---- 场景 1:没有账本时不注入 ----
  {
    reset()
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir })
    const contexts = await assembleOnce(handlers, agent)
    assert.equal(notices(contexts).length, 0, '无账本不应注入')
    console.log('OK 1: 没有 ledger.jsonl → 不注入')
  }

  // ---- 场景 2:账本里有 patch → 注入一次;第二次不重复 ----
  {
    reset()
    addLedger(patchEntry({ newSha: 'abc123deadbeef', edits: 3, confidence: 0.87 }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true })

    const first = await assembleOnce(handlers, agent)
    const ns = notices(first)
    assert.equal(ns.length, 1, '第一次 assemble 应注入回执')
    const text = ns[0].text
    assert.ok(text.includes('【后台技能打磨回执】'), '应含回执标题')
    assert.ok(text.includes('demo-skill'), '应含技能 slug')
    assert.ok(text.includes('改动 3 处'), '应含改动处数')
    assert.ok(text.includes('置信度 0.87'), '应含置信度')
    assert.ok(text.includes('🔧 鲸鱼打磨 +1'), '应含硬信号文案')
    assert.ok(text.includes('不写技能名/路径/具体触发词'), '应含规则说明')
    assert.ok(!text.includes('{{'), '文本不能有裸 {{ (会导致模板插值抛错)')
    console.log('OK 2: 账本 patch → 注入回执,文案字段正确')

    const second = await assembleOnce(handlers, agent)
    assert.equal(notices(second).length, 0, '第二次不应重复注入')
    console.log('OK 3: 同一条改写第二次 assemble 不重复注入')

    const seen = JSON.parse(readFileSync(seenFile, 'utf8'))
    assert.ok(Array.isArray(seen.seen) && seen.seen.length === 1, '去重键应落盘')
    assert.ok(seen.seen[0].includes('demo-skill'), '去重键应含 slug')
    assert.ok(seen.seen[0].includes('abc123deadbeef'), '去重键应含 newSha')
    console.log('OK 4: 去重键落 evolutionDir 状态文件,跨进程可见')

    // 全新 ctx(模拟插件重启)仍不重复
    const rebooted = makeCtx()
    mod.apply(rebooted.ctx, { evolutionDir, patchNoticeBacklog: true })
    const afterReboot = await assembleOnce(rebooted.handlers, agent)
    assert.equal(notices(afterReboot).length, 0, '重启后同一改写过不应再报')
    console.log('OK 5: 插件重启(新 ctx)后同一条改写仍不重复注入')
  }

  // ---- 场景 3:核心回归——单槽覆盖不再丢回执 ----
  // 旧实现:两次 patch 中间夹一次 skipped/error,patch 被 last-result.json 覆盖 → 丢
  // 新实现:账本只追加,两条 patch 都能报
  {
    reset()
    addLedger(patchEntry({ skill: 'skill-a', newSha: 'sha-a', ts: '2026-11-26T01:00:00.000Z' }))
    addLedger({ id: 'x1', ts: '2026-11-26T02:00:00.000Z', actor: 'bg-review', action: 'patch', skill: 'skill-b', edits: 1, newSha: 'sha-b' })
    addLedger({ id: 'x2', ts: '2026-11-27T03:00:00.000Z', actor: 'bg-review', action: 'none' })
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeOrphanMinutes: 0, patchNoticeBacklog: true })
    const contexts = await assembleOnce(handlers, agent)
    const ns = notices(contexts)
    assert.equal(ns.length, 1, '多条应合并成一个上下文块(不刷屏)')
    assert.ok(ns[0].text.includes('2 处已有技能'), '应合并说明 2 处')
    assert.ok(ns[0].text.includes('skill-a') && ns[0].text.includes('skill-b'), '两条都要出现')
    assert.equal((ns[0].text.match(/🔧 鲸鱼打磨 \+1/g) || []).length, 1, '多条只给一个 🔧 信号(计数口径不重复)')
    console.log('OK 6: 单槽覆盖回归——夹着 skipped 的两条 patch 都报,且只给一个 🔧 信号')
  }

  // ---- 场景 4:promote(转正)/create 不触发回执(主人 2026-11-27 明确要求) ----
  {
    reset()
    addLedger({ id: 'p1', ts: '2026-11-27T01:00:00.000Z', actor: 'bg-review', action: 'promote', skill: 'promoted-skill', from: 'inline-review', session: 'sess-main' })
    addLedger({ id: 'p2', ts: '2026-11-27T01:10:00.000Z', actor: 'lead', action: 'promote', skill: 'lead-promoted', session: 'sess-main' })
    addLedger({ id: 'c1', ts: '2026-11-27T01:20:00.000Z', actor: 'manual', action: 'create', skill: 'created-skill', session: 'sess-main' })
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir })
    const contexts = await assembleOnce(handlers, agent)
    assert.equal(notices(contexts).length, 0, 'promote/create 一律不注入回执')
    console.log('OK 7: promote(转正)/create 不触发回执(符合主人要求)')
  }

  // ---- 场景 5:会话定向——本会话新鲜回执优先,别人的新鲜回执留给别人 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'other-skill', newSha: 'sha-other', session: 'sess-other', ts: new Date().toISOString() }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeOrphanMinutes: 30, patchNoticeBacklog: true })
    const contexts = await assembleOnce(handlers, agent)
    assert.equal(notices(contexts).length, 0, '别人会话的新鲜回执不应被本会话领走')
    console.log('OK 8: 会话定向——别的会话新鲜期内的回执不抢')

    // 但孤儿(超过新鲜期)可以被任何会话领走,保证不丢
    addLedger(patchEntry({ skill: 'old-skill', newSha: 'sha-old', session: 'sess-gone', ts: new Date(Date.now() - 3600e3).toISOString() }))
    const c2 = makeCtx()
    mod.apply(c2.ctx, { evolutionDir, patchNoticeOrphanMinutes: 30, patchNoticeBacklog: true })
    const ctx2 = await assembleOnce(c2.handlers, agent)
    assert.equal(notices(ctx2).length, 1, '过期孤儿回执应可被任何会话领走')
    assert.ok(notices(ctx2)[0].text.includes('old-skill'))
    console.log('OK 9: 孤儿兜底——触发会话已关闭的旧回执不永久丢失')
  }

  // ---- 场景 6:本会话新鲜回执排在最前 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'orphan-skill', newSha: 'sha-orphan', session: 'sess-gone', ts: new Date(Date.now() - 3600e3).toISOString() }))
    addLedger(patchEntry({ skill: 'mine-skill', newSha: 'sha-mine', session: 'sess-main', ts: new Date().toISOString() }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeOrphanMinutes: 30, patchNoticeBacklog: true })
    const contexts = await assembleOnce(handlers, agent)
    const text = notices(contexts)[0].text
    assert.ok(text.includes('mine-skill') && text.includes('orphan-skill'), '本会话与孤儿都应报')
    assert.ok(text.indexOf('mine-skill') < text.indexOf('orphan-skill'), '本会话的回执排在前面')
    console.log('OK 10: 本会话回执优先于孤儿回执')
  }

  // ---- 场景 7:坏行/半行容错,不抛异常 ----
  {
    reset()
    writeFileSync(ledgerFile, '{ this is not json\n{"broken":\n' + JSON.stringify(patchEntry({ newSha: 'good-one' })) + '\n', 'utf8')
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true })
    const contexts = await assembleOnce(handlers, agent)
    assert.equal(notices(contexts).length, 1, '坏行跳过后仍能读到合法 patch')
    assert.ok(notices(contexts)[0].text.includes('demo-skill'))
    console.log('OK 11: 账本坏行/半行静默跳过,合法行照常生效')
  }

  // ---- 场景 8:子代理会话跳过 ----
  {
    reset()
    addLedger(patchEntry({ newSha: 'sub-sha' }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true })
    const subAgent = { session: { header: { id: 'sess-sub', origin: 'subagent' } } }
    const contexts = await assembleOnce(handlers, subAgent)
    assert.equal(contexts.length, 0, '子代理会话不应有任何注入')
    console.log('OK 12: 子代理会话完全跳过(不注入、不烧 token)')
  }

  // ---- 场景 9:开关关闭时不注入 ----
  {
    reset()
    addLedger(patchEntry({ newSha: 'off-sha' }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeEnabled: false, patchNoticeBacklog: true })
    const contexts = await assembleOnce(handlers, agent)
    assert.equal(notices(contexts).length, 0, '开关关闭不注入')
    console.log('OK 13: patchNoticeEnabled=false 时不注入')
  }

  // ---- 场景 10:心跳记录回执注入证据 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'hbeat', newSha: 'hb1', edits: 4, confidence: 0.77, session: 'sess-main' }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true })
    await assembleOnce(handlers, agent)
    const hb = JSON.parse(readFileSync(path.join(reviewDir, 'plugin-heartbeat.json'), 'utf8'))
    assert.equal(hb.patchNoticePushes, 1, '心跳应记注入次数')
    assert.ok(String(hb.lastPatchNoticeKey).includes('hbeat'), '心跳应记最近回执键')
    assert.ok(hb.lastPatchNoticeAt, '心跳应记注入时间')
    console.log('OK 14: 心跳记录 patchNoticePushes/lastPatchNoticeKey/lastPatchNoticeAt')
  }

  // ---- 场景 11:草稿提醒与回执可共存 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'both', newSha: 'both1', session: 'sess-main' }))
    const draftsDir = path.join(evolutionDir, 'drafts')
    mkdirSync(draftsDir, { recursive: true })
    writeFileSync(path.join(draftsDir, 'co-exist.md'), '---\ndescription: 与回执共存的草稿\nstatus: draft\n---\n# 草稿\n', 'utf8')
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true })
    const contexts = await assembleOnce(handlers, agent)
    const names = contexts.map((c) => c.name)
    assert.ok(names.includes('auto-evolve:draft-notice'), '草稿提醒应仍在')
    assert.ok(names.includes('auto-evolve:patch-notice'), '回执应同时存在')
    assert.equal(contexts.length, 2, '两个上下文块各自独立')
    console.log('OK 15: 草稿提醒 + 打磨回执可共存,互不覆盖')
  }

  // ---- 场景 12:静默初始化(防刷屏)——首次运行不补报历史积压 ----
  {
    reset()
    // 模拟真实积压:账本里有 20 条历史 patch,去重表为空
    for (let i = 0; i < 20; i++) {
      addLedger(patchEntry({ skill: 'history-' + i, newSha: 'hsha-' + i, ts: '2026-11-01T00:00:00.000Z' }))
    }
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: false })  // 默认配置
    const first = await assembleOnce(handlers, agent)
    assert.equal(notices(first).length, 0, '首次运行应静默初始化,不补报历史积压(防刷屏)')

    // 历史被记入去重表,但没注入任何东西
    const seen = JSON.parse(readFileSync(seenFile, 'utf8'))
    assert.equal(seen.seen.length, 20, '20 条历史应全部记入去重表')
    console.log('OK 16: 静默初始化——20 条历史积压全部记住但不刷屏')

    // 初始化之后新增的一条 patch 应正常报
    addLedger(patchEntry({ skill: 'brand-new', newSha: 'new-sha', session: 'sess-main' }))
    const second = await assembleOnce(handlers, agent)
    const ns = notices(second)
    assert.equal(ns.length, 1, '初始化后新增的改写应正常注入')
    assert.ok(ns[0].text.includes('brand-new'), '只报新增那条,不夹带历史')
    assert.ok(!ns[0].text.includes('history-0'), '历史条目不应再出现')
    console.log('OK 17: 初始化后新改写正常报,历史不夹带')
  }

  // ---- 场景 13:显式开启 backlog 时补报历史 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'backlog-a', newSha: 'bsha-a', ts: '2026-11-01T00:00:00.000Z', session: 'sess-main' }))
    addLedger(patchEntry({ skill: 'backlog-b', newSha: 'bsha-b', ts: '2026-11-02T00:00:00.000Z', session: 'sess-main' }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeOrphanMinutes: 0 })
    const contexts = await assembleOnce(handlers, agent)
    const ns = notices(contexts)
    assert.equal(ns.length, 1, '合并成一个上下文块')
    assert.ok(ns[0].text.includes('backlog-a') && ns[0].text.includes('backlog-b'), 'backlog=true 时补报历史')
    console.log('OK 18: patchNoticeBacklog=true 时补报历史(想看历史时才开)')
  }

  console.log('')
  console.log('patch-notice OK: 18 组断言全过')
  console.log('  注入 / 去重 / 跨进程 / 单槽覆盖回归 / 多条合并 / promote不报 / 会话定向 / 孤儿兜底 / 坏行 / 子代理 / 开关 / 心跳 / 共存')
} finally {
  rmSync(root, { recursive: true, force: true })
}
