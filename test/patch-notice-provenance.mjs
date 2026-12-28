// 端到端验收：bg-review 的 patch 账本必须落 cwd，插件才能按同项目兜底。
// 全部在临时 HOME / evolutionDir 里跑；本地假 OpenAI 端点，不碰真实技能与账本。
// 运行: node test/patch-notice-provenance.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bgReview = path.join(repoRoot, 'evolution', 'bg-review.mjs')
const mod = await import(pathToFileURL(path.join(repoRoot, 'lib', 'index.js')).href)

const root = mkdtempSync(path.join(tmpdir(), 'dsh-patch-notice-e2e-'))
const home = path.join(root, 'home')
const evolutionDir = path.join(root, 'evolution')
const reviewDir = path.join(evolutionDir, 'review')
const ledgerFile = path.join(evolutionDir, 'ledger.jsonl')
const skillSlug = 'demo-cwd-skill'
const skillFile = path.join(home, '.dsh', 'skills', skillSlug, 'SKILL.md')
const sessionId = 'sess-cwd-e2e'
const turn = 2
const projectCwd = path.join(root, 'MockProject', 'SubDir')
const queueFile = path.join(root, 'queue.json')
let server = null

try {
  mkdirSync(path.dirname(skillFile), { recursive: true })
  mkdirSync(reviewDir, { recursive: true })
  const originalSkill = [
    '---',
    'name: demo-cwd-skill',
    'description: 验证后台改写回执 cwd 落账的临时技能',
    'createdBy: agent',
    '---',
    '# Demo CWD Skill',
    '',
    '这是一条给 cwd 落账集成测试用的临时技能，正文要足够长，长度必须超过一百二十个字符，并且只包含一处不会重复的标记。',
    '',
    '唯一标记：OLD_MARKER',
    '',
    '使用说明：先读说明，再按步骤执行；本段文字仅用于测试，不包含任何真实用户数据。',
    '补充说明：这是一条隔离测试用的示例技能，测试结束后整个临时目录都会被删除。',
    '',
  ].join('\n')
  writeFileSync(skillFile, originalSkill, 'utf8')

  const transcript = [
    '### turn ' + turn,
    '[user] ' + '请把这个示例技能的唯一标记更新一下，用来验证后台改写回执能把项目目录一起记到账本里。'.repeat(12),
    '[assistant] ' + '收到，我会只做最小改动并保留原结构。'.repeat(10),
    '[user] ' + '好的，再确认一次，只改唯一标记，不要改动其他内容。'.repeat(8),
  ].join('\n')
  assert.ok(transcript.length >= 600, '测试 transcript 要过 bg-review 的内容门槛')
  writeFileSync(queueFile, JSON.stringify({
    schema: 1,
    producer: 'dsh-auto-evolve',
    sessionId,
    turn,
    cwd: projectCwd,
    createdAt: new Date().toISOString(),
    messageCount: 3,
    messages: [],
    transcript,
  }, null, 2), 'utf8')

  let requestCount = 0
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      requestCount += 1
      let content
      if (requestCount === 1) {
        content = JSON.stringify({
          action: 'patch', target: skillSlug,
          reason: '用一条最小补丁验证 cwd 落账',
          evidence: '会话里要求更新唯一标记',
          confidence: 0.93,
        })
      } else if (requestCount === 2) {
        content = JSON.stringify({
          edits: [{ old_string: '唯一标记：OLD_MARKER', new_string: '唯一标记：NEW_MARKER' }],
          reason: '只改唯一标记，验证补丁链路',
        })
      } else {
        content = JSON.stringify({ action: 'none', reason: 'unexpected extra call', confidence: 0 })
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-test', object: 'chat.completion', model: 'mock-model',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    DSH_EVOLUTION_DIR: evolutionDir,
    DSH_REVIEW_ENDPOINT: 'http://127.0.0.1:' + port + '/v1/chat/completions',
    DSH_REVIEW_API_KEY: 'sk-test-mock',
    DSH_REVIEW_MODEL: 'mock-model',
    DSH_REVIEW_PROVIDER: 'mock-provider',
    DSH_REVIEW_REASONING_EFFORT: 'off',
  }
  const child = spawn(process.execPath, [bgReview, '--queue-file', queueFile, '--trigger', 'plugin'], {
    env, cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (c) => { stdout += c })
  child.stderr.on('data', (c) => { stderr += c })
  const exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  const knownLibuvNoise = process.platform === 'win32' && stderr.includes('UV_HANDLE_CLOSING')
  assert.ok(exitCode === 0 || knownLibuvNoise, 'bg-review 应正常退出(仅允许已知 libuv 噪声); stdout=' + stdout + ' stderr=' + stderr)
  if (knownLibuvNoise) console.log('NOTE: Node 24 Windows libuv 退出噪声(UV_HANDLE_CLOSING)，以 last-result/ledger 为准继续验收')
  assert.equal(requestCount, 2, '应恰好调用假模型两次(stage1 + stage2)')

  const result = JSON.parse(readFileSync(path.join(reviewDir, 'last-result.json'), 'utf8'))
  assert.equal(result.decision, 'patch', '假模型应促成一次 patch: ' + JSON.stringify(result).slice(0, 500))
  assert.equal(result.sessionId, sessionId)
  assert.equal(result.cwd, projectCwd, 'last-result 也要带 cwd 供观测')
  assert.ok(readFileSync(skillFile, 'utf8').includes('NEW_MARKER'), '临时技能的唯一标记应被更新')

  const rows = readFileSync(ledgerFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  const patches = rows.filter((r) => r.action === 'patch')
  assert.equal(patches.length, 1, '应只落一条 patch 账本')
  assert.equal(patches[0].actor, 'bg-review')
  assert.equal(patches[0].session, sessionId)
  assert.equal(patches[0].cwd, projectCwd, 'patch 账本必须落 cwd——回执同项目兜底靠它')
  assert.equal(patches[0].edits, 1)
  console.log('OK 1: bg-review 补丁链路真跑通——patch 账本落 cwd 与 session')

  // 再由插件用「另一会话 + 同一 cwd」认领：模拟同项目兜底。
  const handlers = new Map()
  const ctx = {
    logger: { warn: () => {} },
    on(event, fn) { handlers.set(event, fn); return () => {} },
    effect(fn) { try { fn() } catch { /* ignore */ } },
  }
  mod.apply(ctx, { evolutionDir, patchNoticeBacklog: true, patchNoticeFallbackMinutes: 0 })
  const otherAgent = { session: { header: { id: 'sess-other-project-neighbor', cwd: projectCwd + path.sep } } }
  const assembly = { contexts: [] }
  await handlers.get('system-prompt/assemble')(assembly, { agent: otherAgent }, () => {})
  const notices = assembly.contexts.filter((c) => c.name === 'auto-evolve:patch-notice')
  assert.equal(notices.length, 1, '同 cwd 的另一会话应能认领到这条回执')
  assert.ok(notices[0].text.includes(skillSlug), '回执文本应包含被改写的技能 slug')
  console.log('OK 2: 写进账本的 cwd 真能驱动同项目兜底——端到端回执命中')
} finally {
  if (server) await new Promise((resolve) => server.close(resolve))
  rmSync(root, { recursive: true, force: true })
}

console.log('')
console.log('patch-notice-provenance OK: 2 组端到端断言全过')
