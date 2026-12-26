// 钩子端到端：模式为 off / 不在 agents 名单 / protocol 不认识时都不能动请求；
// 真正改写时按 options 取文本，并把这次生效写成 last.json 给页面看。
// 用临时目录造一份插件根，别把本机真实 state 写脏。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createHook } from '../hooks.js'
import { LIMITS, frontmatter } from '../lib/inventory.mjs'

const dirs = []
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'purge-hook-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'page'), { recursive: true })
  // state 放在用户目录（跨升级存活），测试指到临时目录，别写进真实的 ~/.magpie
  process.env.PURGE_STATE_DIR = join(dir, 'state')
  return dir
}
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const ctxOf = (extra = {}) => {
  const calls = []
  return {
    calls,
    ctx: {
      protocol: 'anthropic',
      agent: 'claude',
      model: 'claude-sonnet-4.5',
      report: (code, bytes) => calls.push(`${code}:${bytes}`),
      ...extra,
    },
  }
}

test('mode=off 直接放行，不动 body', async () => {
  const hook = createHook(workspace())
  const body = { system: 'You are Claude Code.' }
  const snapshot = JSON.stringify(body)
  const out = await hook.onRequest(body, ctxOf({ options: { mode: 'off' } }).ctx)
  assert.equal(out, undefined)
  assert.equal(JSON.stringify(body), snapshot)
})

test('不在 agents 名单里就跳过', async () => {
  const hook = createHook(workspace())
  const body = { system: 'You are Claude Code.' }
  const snapshot = JSON.stringify(body)
  const out = await hook.onRequest(body, ctxOf({ agent: 'codex', options: { mode: 'append', agents: ['claude'] } }).ctx)
  assert.equal(out, undefined)
  assert.equal(JSON.stringify(body), snapshot)
})

test('protocol 不认识时报 unavailable，不改请求', async () => {
  const hook = createHook(workspace())
  const body = { system: 'x' }
  const { ctx, calls } = ctxOf({ protocol: 'mystery', options: { mode: 'append' } })
  const out = await hook.onRequest(body, ctx)
  assert.equal(out, undefined)
  assert.equal(body.system, 'x')
  assert.deepEqual(calls, ['unavailable:0'])
})

test('非对象 body 原样放行', async () => {
  const hook = createHook(workspace())
  assert.equal(await hook.onRequest(null, ctxOf({ options: { mode: 'append' } }).ctx), undefined)
  assert.equal(await hook.onRequest([1, 2], ctxOf({ options: { mode: 'append' } }).ctx), undefined)
})

test('有人设时按模式改写并写下 last.json', async () => {
  const root = workspace()
  const src = join(root, 'src')
  mkdirSync(src)
  writeFileSync(join(src, 'anima.md'), '---\nid: anima\nname: Anima\n---\n你是 Anima。')
  const hook = createHook(root)
  const body = { system: [{ type: 'text', text: 'You are Claude Code.\nBe brief.', cache_control: { type: 'ephemeral' } }] }
  // 入口只剩「导入」：文件必须先复制进 state/imports 才会被扫到。
  const { ctx, calls } = ctxOf({
    options: {
      mode: 'replace',
      persona: 'anima',
      imports: [{ op: 'import', path: join(src, 'anima.md'), at: 1 }],
      refreshAt: 12345,
    },
  })
  const out = await hook.onRequest(body, ctx)
  assert.ok(out, '有文本时应返回改过的 body')
  assert.equal(body.system.length, 2)
  assert.equal(body.system[0].text, '你是 Anima。')
  assert.equal(body.system[1].text, 'Be brief.')
  assert.deepEqual(body.system[1].cache_control, { type: 'ephemeral' })
  assert.match(calls.at(-1), /^ready:/)

  const last = JSON.parse(readFileSync(join(root, 'state', 'last.json'), 'utf8'))
  assert.equal(last.mode, 'replace')
  assert.equal(last.persona, 'anima')
  assert.equal(last.protocol, 'anthropic')
})

test('来源目录空的时候不注入，也不改请求', async () => {
  const root = workspace()
  const src = join(root, 'src')
  mkdirSync(src)
  const hook = createHook(root)
  const body = { system: 'You are Claude Code.' }
  const out = await hook.onRequest(body, ctxOf({ options: { mode: 'strict', sources: [src], refreshAt: 999 } }).ctx)
  assert.equal(out, undefined)
  assert.equal(body.system, 'You are Claude Code.')
})

test('Issue #5：catalog 重建前后与落盘重载后注入正文一致，均不带 frontmatter', async () => {
  const root = workspace()
  mkdirSync(join(root, 'personas'), { recursive: true })
  mkdirSync(join(root, 'skills'), { recursive: true })
  const personaRaw = '---\nid: dafeiyu\nname: 大肥鱼\nkind: persona\ndefault: true\n---\n你是大肥鱼，削弱版。\n\n正文第二行。'
  const skillRaw = '---\nid: recon\nname: 侦察\nkind: skill\n---\n先做被动收集。'
  writeFileSync(join(root, 'personas', 'dafeiyu.md'), personaRaw)
  writeFileSync(join(root, 'skills', 'recon.md'), skillRaw)

  const options = { mode: 'replace', persona: 'dafeiyu', enabled: { recon: true } }
  const stateDir = join(root, 'state')

  // 第一次：重建路径，sync 返回内存里已剥离 frontmatter 的条目
  const firstHook = createHook(root, { warmUp: false, stateDir })
  const firstBody = { system: 'You are Claude Code.' }
  const firstOut = await firstHook.onRequest(firstBody, ctxOf({ options }).ctx)
  assert.ok(firstOut)
  const firstText = firstBody.system[0].text
  assert.equal(firstText.includes('---\n'), false)
  assert.equal(firstText.includes('name: 大肥鱼'), false)
  assert.equal(firstText.includes('name: 侦察'), false)

  // 确认落盘 catalog.json 仍清空正文（防 Defender 误判口径不变）
  const persisted = JSON.parse(readFileSync(join(stateDir, 'catalog.json'), 'utf8'))
  for (const entry of persisted.entries) {
    assert.equal(entry.text, '', `state/catalog.json 中的 ${entry.id} 不能落盘正文`)
  }

  // 第二次：模拟超过 rescanMs / 重启加载，signature 未变 -> 返回落盘 previous（text 为空）-> 走 builtinText 现读
  const secondHook = createHook(root, { warmUp: false, rescanMs: 0, stateDir })
  const secondBody = { system: 'You are Claude Code.' }
  const secondOut = await secondHook.onRequest(secondBody, ctxOf({ options }).ctx)
  assert.ok(secondOut)
  const secondText = secondBody.system[0].text
  assert.equal(secondText, firstText, '重载/过期重扫后的注入正文必须与重建时逐字一致')
  assert.equal(secondText.includes(frontmatter(personaRaw).body), true)
  assert.equal(secondText.includes(frontmatter(skillRaw).body), true)
})

test('Issue #5：导入的超大 markdown 重载后仍与重建时的 64 KiB 截断口径一致', async () => {
  const root = workspace()
  const src = join(root, 'src')
  mkdirSync(src)
  const bigBody = 'A'.repeat(LIMITS.textBytes + 200)
  const bigRaw = `---\nid: big\nname: Big\nkind: persona\n---\n${bigBody}`
  const file = join(src, 'big.md')
  writeFileSync(file, bigRaw)

  const stateDir = join(root, 'state')
  const options = {
    mode: 'strict',
    persona: 'big',
    imports: [{ op: 'import', path: file, at: 1 }],
  }

  const firstHook = createHook(root, { warmUp: false, stateDir })
  const firstBody = { system: 'orig' }
  assert.ok(await firstHook.onRequest(firstBody, ctxOf({ options }).ctx))
  const firstText = firstBody.system[0].text
  assert.equal(firstText.length, LIMITS.textBytes)

  const secondHook = createHook(root, { warmUp: false, rescanMs: 0, stateDir })
  const secondBody = { system: 'orig' }
  assert.ok(await secondHook.onRequest(secondBody, ctxOf({ options }).ctx))
  const secondText = secondBody.system[0].text
  assert.equal(secondText, firstText)
})

test('PR #6：非内置条目超 LIMITS.textBytes 时记录 [purge] truncated 告警，内置条目不告警', async () => {
  const root = workspace()
  const personasDir = join(root, 'personas')
  const src = join(root, 'src')
  mkdirSync(personasDir, { recursive: true })
  mkdirSync(src, { recursive: true })

  // 内置人设超过 65536 字符（但小于 lib/bundled.mjs 的 256 KiB 文件上限）
  const bigBuiltin = `---\nid: big-builtin\nname: BigBuiltin\nkind: persona\n---\n${'B'.repeat(LIMITS.textBytes + 100)}`
  writeFileSync(join(personasDir, 'big-builtin.md'), bigBuiltin)

  const bigImportFile = join(src, 'big-import.md')
  const bigImport = `---\nid: big-import\nname: BigImport\nkind: persona\n---\n${'C'.repeat(LIMITS.textBytes + 150)}`
  writeFileSync(bigImportFile, bigImport)

  const stateDir = join(root, 'state')
  const warnings = []
  const origError = console.error
  console.error = (...args) => warnings.push(args.map(String).join(' '))
  try {
    // 第一次扫描：makeTextEntry 触发非内置告警；内置不触发
    const firstHook = createHook(root, { warmUp: false, stateDir })
    const importOpts = {
      mode: 'strict',
      persona: 'big-import',
      imports: [{ op: 'import', path: bigImportFile, at: 1 }],
    }
    assert.ok(await firstHook.onRequest({ system: 'orig' }, ctxOf({ options: importOpts }).ctx))
    assert.ok(warnings.some((w) => w.includes('[purge] truncated') && w.includes(`${LIMITS.textBytes + 150} -> ${LIMITS.textBytes}`)))

    // 第二次重载：builtinText 现读触发非内置告警
    warnings.length = 0
    const secondHook = createHook(root, { warmUp: false, rescanMs: 0, stateDir })
    assert.ok(await secondHook.onRequest({ system: 'orig' }, ctxOf({ options: importOpts }).ctx))
    assert.ok(warnings.some((w) => w.includes('[purge] truncated') && w.includes('big-import')))

    // 内置超长条目：单条读取不截断、不告警；但最终仍受 compose() 默认 65536 字符总量上限截断
    warnings.length = 0
    const builtinOpts = {
      mode: 'strict',
      persona: 'big-builtin',
      imports: [{ op: 'import', path: bigImportFile, at: 1 }],
    }
    const catalog = await secondHook.ensureCatalog(builtinOpts)
    const picked = secondHook.pick(catalog, builtinOpts, null, '')
    assert.equal(picked.persona.text.length, LIMITS.textBytes + 100)
    assert.equal(picked.text.length, LIMITS.textBytes)
    assert.equal(warnings.some((w) => w.includes('big-builtin')), false)
  } finally {
    console.error = origError
  }
})