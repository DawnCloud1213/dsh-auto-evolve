// @dawn/dsh-auto-evolve 后台改写回执：账本增量信号源 + 源会话优先/同项目兜底 + 去重
//
// 2026-12-28 重写投递归属：
//   - 只认 actor === 'bg-review' 的 patch（主模型/手工 patch 不算后台回执）
//   - 源会话永远优先（保质期内）；过了宽限期只让同一规范化 cwd 的会话兜底
//   - 24h 绝对保质期；无 session 作废；无 cwd 只认源会话；不跨项目、无孤儿收养
//
// 运行: node test/patch-notice.mjs
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const mod = await import(new URL('../lib/index.js', import.meta.url).href)

const root = mkdtempSync(path.join(tmpdir(), 'dsh-patch-notice-'))
const proj = path.join(root, 'proj-a')
const otherProj = path.join(root, 'proj-b')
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
  const agent = { session: { header: { id: 'sess-main', cwd: proj } } }
  const agentOtherProject = { session: { header: { id: 'sess-other', cwd: otherProj } } }
  const recent = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString()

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
      cwd: proj,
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

  // ---- 场景 2:账本里的 bg-review patch → 注入一次;第二次不重复 ----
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
    console.log('OK 2: 账本 bg-review patch → 注入回执,文案字段与原版一致')

    const second = await assembleOnce(handlers, agent)
    assert.equal(notices(second).length, 0, '第二次不应重复注入')
    console.log('OK 3: 同一条改写第二次 assemble 不重复注入')

    const seen = JSON.parse(readFileSync(seenFile, 'utf8'))
    assert.ok(Array.isArray(seen.seen) && seen.seen.length === 1, '去重键应落盘')
    assert.ok(seen.seen[0].includes('demo-skill'), '去重键应含 slug')
    assert.ok(seen.seen[0].includes('abc123deadbeef'), '去重键应含 newSha')
    console.log('OK 4: 去重键落 evolutionDir 状态文件,跨进程可见')

    const rebooted = makeCtx()
    mod.apply(rebooted.ctx, { evolutionDir, patchNoticeBacklog: true })
    const afterReboot = await assembleOnce(rebooted.handlers, agent)
    assert.equal(notices(afterReboot).length, 0, '重启后同一改写过不应再报')
    console.log('OK 5: 插件重启(新 ctx)后同一条改写仍不重复注入')
  }

  // ---- 场景 3:核心回归——单槽覆盖不再丢回执 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'skill-a', newSha: 'sha-a', ts: recent(5) }))
    addLedger(patchEntry({ skill: 'skill-b', newSha: 'sha-b', ts: recent(4), edits: 1 }))
    addLedger({ id: 'x2', ts: recent(3), actor: 'bg-review', action: 'none' })
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true })
    const contexts = await assembleOnce(handlers, agent)
    const ns = notices(contexts)
    assert.equal(ns.length, 1, '多条应合并成一个上下文块(不刷屏)')
    assert.ok(ns[0].text.includes('2 处已有技能'), '应合并说明 2 处')
    assert.ok(ns[0].text.includes('skill-a') && ns[0].text.includes('skill-b'), '两条都要出现')
    assert.equal((ns[0].text.match(/🔧 鲸鱼打磨 \+1/g) || []).length, 1, '多条只给一个 🔧 信号(计数口径不重复)')
    console.log('OK 6: 单槽覆盖回归——夹着 skipped 的两条 patch 都报,且只给一个 🔧 信号')
  }

  // ---- 场景 4:promote/create 一律不报 ----
  {
    reset()
    addLedger({ id: 'p1', ts: recent(10), actor: 'bg-review', action: 'promote', skill: 'promoted-skill', session: 'sess-main', cwd: proj })
    addLedger({ id: 'c1', ts: recent(9), actor: 'manual', action: 'create', skill: 'created-skill', session: 'sess-main', cwd: proj })
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true })
    const contexts = await assembleOnce(handlers, agent)
    assert.equal(notices(contexts).length, 0, 'promote/create 一律不注入回执')
    console.log('OK 7: promote(转正)/create 不触发回执')
  }

  // ---- 场景 5:来源只认 actor === 'bg-review' ----
  {
    reset()
    addLedger(patchEntry({ actor: 'lead', skill: 'lead-skill', newSha: 'lead-sha' }))
    addLedger(patchEntry({ actor: 'manual', skill: 'manual-skill', newSha: 'manual-sha' }))
    addLedger(patchEntry({ actor: undefined, skill: 'actorless-skill', newSha: 'actorless-sha' }))
    addLedger(patchEntry({ actor: 'curator', skill: 'curator-skill', newSha: 'curator-sha' }))
    addLedger(patchEntry({ actor: 'bg-review', skill: 'bg-only-skill', newSha: 'bg-only-sha' }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true })
    const contexts = await assembleOnce(handlers, agent)
    const ns = notices(contexts)
    assert.equal(ns.length, 1, '只应注入 bg-review 那条')
    assert.ok(ns[0].text.includes('bg-only-skill'))
    assert.ok(!ns[0].text.includes('lead-skill') && !ns[0].text.includes('manual-skill'), '主模型/手工 patch 不应变成回执')
    assert.ok(!ns[0].text.includes('curator-skill') && !ns[0].text.includes('actorless-skill'), '无 actor/其他 actor 一律不算后台回执')
    console.log('OK 8: 来源过滤——只认 actor === bg-review,主模型/手工 patch 不再误报')
  }

  // ---- 场景 6:会话定向——别人的同项目新鲜回执,宽限期内不抢 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'other-skill', newSha: 'sha-other', session: 'sess-other', cwd: proj, ts: recent(1) }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeFallbackMinutes: 30 })
    const contexts = await assembleOnce(handlers, agent)
    assert.equal(notices(contexts).length, 0, '同项目其他会话在宽限期内也不能抢源会话的回执')
    console.log('OK 9: 宽限期内只认源会话,同项目其他会话不抢')
  }

  // ---- 场景 7:满宽限期 + 同项目 cwd → 才可兜底;只投一次 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'same-proj-skill', newSha: 'sha-same-proj', session: 'sess-other', cwd: proj, ts: recent(31) }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeFallbackMinutes: 30 })
    const first = notices(await assembleOnce(handlers, agent))
    assert.equal(first.length, 1, '过了宽限期且同一 cwd,同项目会话可以兜底')
    assert.ok(first[0].text.includes('same-proj-skill'))
    const second = notices(await assembleOnce(handlers, agent))
    assert.equal(second.length, 0, '兜底过的回执不能重复再投')
    const sourceAgent = { session: { header: { id: 'sess-other', cwd: proj } } }
    const after = notices(await assembleOnce(handlers, sourceAgent))
    assert.equal(after.length, 0, '已被同项目兜底领走的回执,源会话也不能再报一次')
    console.log('OK 10: 同项目兜底——宽限期后同一 cwd 可领,且只投一次')
  }

  // ---- 场景 8:跨项目即使过了宽限期也绝不抢 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'other-proj-skill', newSha: 'sha-other-proj', session: 'sess-other', cwd: otherProj, ts: recent(120) }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeFallbackMinutes: 30 })
    const contexts = await assembleOnce(handlers, agent)
    assert.equal(notices(contexts).length, 0, '别的项目即使已过宽限期也不能投到本项目')
    console.log('OK 11: 跨项目隔离——过了宽限期也不串门')
  }

  // ---- 场景 9:源会话自己的回执,过了宽限期仍能领 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'late-source-skill', newSha: 'sha-late-source', session: 'sess-main', cwd: otherProj, ts: recent(120) }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeFallbackMinutes: 30 })
    const ns = notices(await assembleOnce(handlers, agent))
    assert.equal(ns.length, 1, '超过宽限期后源会话仍有权领取自己的回执(即便 cwd 不一致)')
    assert.ok(ns[0].text.includes('late-source-skill'))
    console.log('OK 12: 源会话永远优先——过宽限期仍能收到自己的回执')
  }

  // ---- 场景 10:源会话优先于同项目兜底排序 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'fallback-skill', newSha: 'sha-fallback', session: 'sess-other', cwd: proj, ts: recent(60) }))
    addLedger(patchEntry({ skill: 'mine-skill', newSha: 'sha-mine', session: 'sess-main', cwd: proj, ts: recent(1) }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeFallbackMinutes: 30 })
    const contexts = await assembleOnce(handlers, agent)
    const ns = notices(contexts)
    assert.equal(ns.length, 1, '两条应合并到同一个上下文块')
    const text = ns[0].text
    assert.ok(text.includes('mine-skill') && text.includes('fallback-skill'), '源会话与同项目兜底都应报')
    assert.ok(text.indexOf('mine-skill') < text.indexOf('fallback-skill'), '源会话回执排在兜底回执前面')
    console.log('OK 13: 源会话回执优先于同项目兜底回执')
  }

  // ---- 场景 11:24h 绝对保质期,过期连源会话也不投 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'expired-skill', newSha: 'sha-expired', session: 'sess-main', cwd: proj, ts: new Date(Date.now() - 25 * 3600e3).toISOString() }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeExpireHours: 24 })
    assert.equal(notices(await assembleOnce(handlers, agent)).length, 0, '超过 24h 的回执不应注入')
    assert.equal(notices(await assembleOnce(handlers, agent)).length, 0, '过期回执以后也不会复活')
    console.log('OK 14: 24h 过期作废——过期连源会话也不再投')
  }

  // ---- 场景 12:无 cwd 的旧条目不参与同项目兜底,只认源会话 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'no-cwd-skill', newSha: 'sha-no-cwd', session: 'sess-other', cwd: undefined, ts: recent(120) }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeFallbackMinutes: 30 })
    assert.equal(notices(await assembleOnce(handlers, agent)).length, 0, '无 cwd 的旧条目不能给同项目其他会话兜底')
    const sourceAgent = { session: { header: { id: 'sess-other', cwd: otherProj } } }
    const mine = notices(await assembleOnce(handlers, sourceAgent))
    assert.equal(mine.length, 1, '无 cwd 的旧条目仍可回到它的源会话')
    assert.ok(mine[0].text.includes('no-cwd-skill'))
    console.log('OK 15: 无 cwd 旧条目——不做同项目兜底,只认源会话')
  }

  // ---- 场景 13:无 session 的旧条目直接作废 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'no-session-skill', newSha: 'sha-no-session', session: undefined, cwd: proj, ts: recent(1) }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true })
    assert.equal(notices(await assembleOnce(handlers, agent)).length, 0, '无 session 的条目无法归属,不投给任何人')
    assert.equal(notices(await assembleOnce(handlers, agentOtherProject)).length, 0, '换项目会话也不投')
    console.log('OK 16: 无 session 旧条目直接作废,永不跨会话乱投')
  }

  // ---- 场景 14:cwd 规范化(大小写/斜杠/尾分隔符) ----
  {
    reset()
    const variant = (process.platform === 'win32' ? proj.toUpperCase() : proj) + path.sep + path.sep
    addLedger(patchEntry({ skill: 'norm-skill', newSha: 'sha-norm', session: 'sess-other', cwd: variant, ts: recent(60) }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeFallbackMinutes: 30 })
    const agentTrailing = { session: { header: { id: 'sess-main', cwd: proj + path.sep } } }
    const ns = notices(await assembleOnce(handlers, agentTrailing))
    assert.equal(ns.length, 1, '规范化后相同的 cwd 应能同项目兜底')
    assert.ok(ns[0].text.includes('norm-skill'))
    console.log('OK 17: cwd 规范化——大小写/尾分隔符差异不影响同项目匹配')
  }

  // ---- 场景 15:会话没有 cwd 时不能拿 process.cwd() 冒充 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'process-cwd-skill', newSha: 'sha-process-cwd', session: 'sess-other', cwd: process.cwd(), ts: recent(60) }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeFallbackMinutes: 30 })
    const noCwdAgent = { session: { header: { id: 'sess-main' } } }
    assert.equal(notices(await assembleOnce(handlers, noCwdAgent)).length, 0, '会话没写 cwd 时不应拿 process.cwd() 来兜底')
    console.log('OK 18: 无会话 cwd 不拿 process.cwd() 冒充,不误投')
  }

  // ---- 场景 16:旧配置名 patchNoticeOrphanMinutes 仍生效(兼容别名) ----
  {
    reset()
    addLedger(patchEntry({ skill: 'legacy-config-skill', newSha: 'sha-legacy-config', session: 'sess-other', cwd: proj, ts: recent(1) }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeOrphanMinutes: 0 })
    const ns = notices(await assembleOnce(handlers, agent))
    assert.equal(ns.length, 1, '旧配置名应被当作 patchNoticeFallbackMinutes 的兼容别名')
    console.log('OK 19: 旧配置名 patchNoticeOrphanMinutes 兼容为宽限分钟')
  }

  // ---- 场景 17:坏行/半行容错,不抛异常 ----
  {
    reset()
    writeFileSync(ledgerFile, '{ this is not json\n{"broken":\n' + JSON.stringify(patchEntry({ newSha: 'good-one' })) + '\n', 'utf8')
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true })
    const contexts = await assembleOnce(handlers, agent)
    assert.equal(notices(contexts).length, 1, '坏行跳过后仍能读到合法 patch')
    assert.ok(notices(contexts)[0].text.includes('demo-skill'))
    console.log('OK 20: 账本坏行/半行静默跳过,合法行照常生效')
  }

  // ---- 场景 18:子代理会话跳过 ----
  {
    reset()
    addLedger(patchEntry({ newSha: 'sub-sha' }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true })
    const subAgent = { session: { header: { id: 'sess-sub', cwd: proj, origin: 'subagent' } } }
    const contexts = await assembleOnce(handlers, subAgent)
    assert.equal(contexts.length, 0, '子代理会话不应有任何注入')
    console.log('OK 21: 子代理会话完全跳过(不注入、不烧 token)')
  }

  // ---- 场景 19:开关关闭时不注入 ----
  {
    reset()
    addLedger(patchEntry({ newSha: 'off-sha' }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeEnabled: false, patchNoticeBacklog: true })
    const contexts = await assembleOnce(handlers, agent)
    assert.equal(notices(contexts).length, 0, '开关关闭不注入')
    console.log('OK 22: patchNoticeEnabled=false 时不注入')
  }

  // ---- 场景 20:心跳记录回执注入证据 ----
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
    console.log('OK 23: 心跳记录 patchNoticePushes/lastPatchNoticeKey/lastPatchNoticeAt')
  }

  // ---- 场景 21:草稿提醒与回执可共存(草稿提醒不在本次改动范围) ----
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
    console.log('OK 24: 草稿提醒 + 打磨回执可共存,互不覆盖')
  }

  // ---- 场景 22:静默初始化(防刷屏)——首次运行不补报历史积压 ----
  {
    reset()
    for (let i = 0; i < 20; i++) {
      addLedger(patchEntry({ skill: 'history-' + i, newSha: 'hsha-' + i, ts: '2026-11-01T00:00:00.000Z', cwd: proj }))
    }
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: false })
    const first = await assembleOnce(handlers, agent)
    assert.equal(notices(first).length, 0, '首次运行应静默初始化,不补报历史积压(防刷屏)')
    const seen = JSON.parse(readFileSync(seenFile, 'utf8'))
    assert.equal(seen.seen.length, 20, '20 条历史应全部记入去重表')
    addLedger(patchEntry({ skill: 'brand-new', newSha: 'new-sha', session: 'sess-main' }))
    const ns = notices(await assembleOnce(handlers, agent))
    assert.equal(ns.length, 1, '初始化后新增的改写应正常注入')
    assert.ok(ns[0].text.includes('brand-new'), '只报新增那条,不夹带历史')
    assert.ok(!ns[0].text.includes('history-0'), '历史条目不应再出现')
    console.log('OK 25: 静默初始化——20 条历史全部记住但不刷屏,初始化后新改写正常报')
  }

  // ---- 场景 23:显式关闭静默初始化时,24h 内的积压可补报 ----
  {
    reset()
    addLedger(patchEntry({ skill: 'backlog-a', newSha: 'bsha-a', ts: recent(120), cwd: proj }))
    addLedger(patchEntry({ skill: 'backlog-b', newSha: 'bsha-b', ts: recent(60), cwd: proj }))
    addLedger(patchEntry({ skill: 'backlog-expired', newSha: 'bsha-expired', ts: new Date(Date.now() - 25 * 3600e3).toISOString() }))
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeFallbackMinutes: 30 })
    const contexts = await assembleOnce(handlers, agent)
    const ns = notices(contexts)
    assert.equal(ns.length, 1, '合并成一个上下文块')
    assert.ok(ns[0].text.includes('backlog-a') && ns[0].text.includes('backlog-b'), 'backlog=true 时 24h 内的历史可补报')
    assert.ok(!ns[0].text.includes('backlog-expired'), '即使显式开 backlog,超过 24h 的过期回执也不能复活')
    console.log('OK 26: patchNoticeBacklog=true 只补报 24h 内历史,过期条目不复活')
  }

  console.log('')
  console.log('patch-notice OK: 26 组断言全过')
  console.log('  注入 / 去重 / 跨进程 / 单槽覆盖 / 多条合并 / promote不报 / 来源过滤 / 源会话优先 / 同项目兜底 / 跨项目隔离 / 24h过期 / 无cwd / 无session / cwd规范化 / 旧配置名 / 坏行 / 子代理 / 开关 / 心跳 / 共存 / 静默初始化 / backlog')
} finally {
  rmSync(root, { recursive: true, force: true })
}
