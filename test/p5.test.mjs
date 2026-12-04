/**
 * p5.test.mjs —— 2026-10-23 这一轮的回归测试
 *
 * 守四件事：
 *   1. **三个时段各自独立**：把"醒来时间"改坏，不能顺手把"上网时间"也改掉。
 *   2. **上网时段真的生效**：不在时段里就不许碰 B 站接口（不是先请求再丢弃）。
 *   3. **保存不会被 400 挡回来**：观测台提交的 chat / memory / window / browse.window /
 *      bili 必须在 /config 的白名单里。曾漏登记过两次，界面点"保存"直接报错。
 *      现在有一条用例直接从 client.js 的 buildConfig() 反查这张白名单，不再靠手写清单。
 *   4. **设置界面文案不带性别代词**：她/他 在面向用户的字符串里必须为零。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import { normalizeConfig, inWindow, DEFAULTS } from '../lib/core/settings.js'
import { lookBeforeWake } from '../lib/life/schedule/scheduler.js'
import { registerObserve } from '../lib/ui/observe.js'
import { HER_TOOLS, rememberFromView } from '../lib/ops/dev/restrict.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT = join(HERE, '..', 'lib', 'client.js')
const OBSERVE = join(HERE, '..', 'lib', 'ui', 'observe.js')

test('上网/知乎/说话的时段已删除：固定作息接管，不再有这三段默认值', () => {
  const cfg = normalizeConfig({})
  assert.equal(cfg.browse.window, undefined, 'B 站时段已删')
  assert.equal(cfg.comment.window, undefined, '说话时段已删')
  assert.equal(cfg.zhihu.window, undefined, '知乎时段已删')
  // 醒来时段还在配置里（手动叫醒的时间口径用它），但不再驱动自动醒来
  assert.deepEqual(cfg.window, DEFAULTS.window)
})

test('上网时段支持跨零点', () => {
  const cfg = normalizeConfig({ browse: { window: ['22:00', '02:00'] } })
  const at = (h) => new Date(2026, 9, 23, h, 30, 0)
  assert.equal(inWindow({ window: cfg.browse.window }, at(23)), true)
  assert.equal(inWindow({ window: cfg.browse.window }, at(1)), true)
  assert.equal(inWindow({ window: cfg.browse.window }, at(12)), false)
})

test('不在上网时段时，一次 B 站接口都不发', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fish-p5-'))
  try {
    const calls = []
    const client = new Proxy({}, {
      get: (_t, k) => (...a) => { calls.push(String(k)); return { ok: false } },
    })
    const cfg = normalizeConfig({ browse: { window: ['09:00', '10:00'] } })
    const out = await lookBeforeWake(root, { name: '测试' }, cfg, '2026-10-23', {
      client,
      now: new Date(2026, 9, 23, 15, 0, 0), // 15:00，在时段外
      events: [],
    }, () => {})
    assert.equal(out.text, '')
    assert.deepEqual(out.picks, [])
    assert.equal(out.acted.bili ?? false, false, '没上网就不算动作')
    assert.equal(out.blocked.bili, true, '被时段挡住要标出来（本段停手用）')
    assert.deepEqual(calls, [], '时段外不该碰任何接口')
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('在上网时段内会真的去取素材（证明闸门不是永远关着）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fish-p5b-'))
  try {
    const calls = []
    const client = new Proxy({}, {
      get: (_t, k) => (...a) => { calls.push(String(k)); return { ok: false, note: 'stub' } },
    })
    const cfg = normalizeConfig({ browse: { window: ['09:00', '18:00'] } })
    await lookBeforeWake(root, { name: '测试' }, cfg, '2026-10-23', {
      client,
      now: new Date(2026, 9, 23, 10, 0, 0),
      events: [],
    }, () => {})
    assert.ok(calls.length > 0, '时段内应该走进去')
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

/** 极简假 ctx：只提供 observe 需要的两个服务 */
function fakeCtx(root) {
  const routes = []
  const cfg = { connection: null }
  const webServer = { register: (def) => { routes.push(def); return () => {} } }
  return {
    routes,
    cfg,
    get: (k) => (k === 'connection' ? cfg.connection : k === 'webServer' ? webServer : undefined),
    webServer,
    tools: { register: () => {} },
    slots: { inject: () => {}, register: () => {} },
    effect: (fn) => fn(),
    on: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    log: () => {},
    root,
  }
}

test('/config 白名单收下观测台提交的全部环境键（含 chat 与 memory）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fish-p5c-'))
  try {
    const ctx = fakeCtx(root)
    ctx.cfg.connection = { requestRejection: () => null }
    registerObserve(ctx, { root })
    const route = ctx.routes.find((r) => String(r.path || '').endsWith('/config'))
    assert.ok(route, '必须有 /config 路由')

    // 这是观测台 save() 实际提交的形状
    const patch = {
      absenceAfterDays: 3,
      daily: { events: 1, questions: 1 },
      diary: { visible: true, enabled: true },
      avoid: { keywords: ['恐怖'] },
      window: ['19:00', '22:00'],
      browse: { enabled: true, perDay: 2, topN: 5, danmaku: 3, window: ['08:30', '22:30'] },
      // bili 是 2026-10-29 用户真机踩到的：0.6.5 加了这两个设置项，
      // 客户端整表提交一直带着它们，白名单漏登记 → 改任何一项都报 400。
      bili: { minIntervalMs: 900, jitterMs: 300 },
      notify: { enabled: false },
      chat: { rotateAfter: 30 },
      memory: { docBudget: 1500 },
      comment: { enabled: false, perDay: 1, replyPerDay: 2, replyToReplies: true, scanEveryMin: 30, window: ['20:00', '23:00'] },
      // channels 是 2026-11-02 合并版加的：渠道页签的开关与群白名单走的是同一条路由。
      // 历史教训同 bili——漏登记一个顶层键，整张表都存不进去，而界面只说「没存上」。
      channels: { qq: { enabled: true, wsUrl: 'ws://127.0.0.1:3001', accessToken: '', replyInGroup: false, groups: ['123', '456'] } },
    }
    const body = JSON.stringify(patch)
    const req = {
      method: 'POST',
      url: '/dsh-fish-river/config',
      headers: { 'content-type': 'application/json' },
      on: (ev, fn) => { if (ev === 'data') fn(Buffer.from(body, 'utf8')); if (ev === 'end') fn() },
    }
    let status = 0
    let payload = null
    const res = {
      writeHead: (s) => { status = s },
      end: (s) => { payload = JSON.parse(s || '{}') },
      setHeader: () => {},
    }
    await route.handler(req, res)
    assert.equal(status, 200, `保存不该被挡回来：${JSON.stringify(payload)}`)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.config.browse.window, ['08:30', '22:30'])
    assert.deepEqual(payload.config.window, ['19:00', '22:00'])
    assert.equal(payload.config.chat.rotateAfter, 30)
    assert.equal(payload.config.memory.docBudget, 1500)
    assert.equal(payload.config.bili.minIntervalMs, 900, '请求间隔必须真的存进去')
    assert.equal(payload.config.bili.jitterMs, 300, '请求抖动必须真的存进去')
    assert.equal(payload.config.channels.qq.enabled, true, '渠道开关必须真的存进去')
    assert.deepEqual(payload.config.channels.qq.groups, ['123', '456'], '群白名单必须真的存进去')
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('观测台提交的每个顶层键都在 /config 白名单里（防漂移）', async () => {
  // 2026-10-29 用户真机报「没保存：不允许修改：bili」：0.6.5 加了 bili 两个设置项，
  // 客户端整表提交带着它，服务端白名单没登记 → **每一项设置都存不进去**。
  // 上一版回归测试手写了一份 patch 形状，自己也会漏，所以这里改成互相反查：
  //   客户端 buildConfig() 的顶层键 ←→ 服务端 allowed 数组，缺一个就红。
  const client = await readFile(CLIENT, 'utf8')
  const start = client.indexOf('const buildConfig = () => ({')
  assert.ok(start > 0, '找不到 buildConfig()')
  const end = client.indexOf('\n      })', start)
  assert.ok(end > start, '找不到 buildConfig() 的结尾')
  // 顶层键缩进 8 空格；子键缩进更深，正好靠缩进区分开。
  const keys = [...client.slice(start, end).matchAll(/^ {8}([a-zA-Z]+):/gm)].map((m) => m[1])
  assert.ok(keys.length >= 10, `buildConfig() 只解析出 ${keys.length} 个顶层键，缩进可能变了`)

  const server = await readFile(OBSERVE, 'utf8')
  const m = server.match(/const allowed = \[([^\]]+)\]/)
  assert.ok(m, '找不到 /config 的白名单')
  const allowed = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1])

  const missing = keys.filter((k) => !allowed.includes(k))
  assert.deepEqual(missing, [], `这些键客户端会提交、服务端会 400 挡回来：${missing.join(', ')}`)
})

test('comment 组里每个子键都要从 /config 回填（2026-12-04：atOwner 漏回填导致「关了没效果」）', async () => {
  // 现场事实：`atOwner` 只由 /owner 那条异步请求回填，`/config` 加载里漏了它。
  // 而 useState 的初始值是 true、自动保存是**整表提交**——/owner 还没返回时
  // 用户改任何别的设置，就会带着 atOwner:true 把刚关掉的 false 覆盖回去，
  // 表现为「关了 @ 你，发评论照样 @」。
  //
  // 这条测试守的是更宽的一层：buildConfig() 里 comment.* 提交的每个子键，
  // 加载配置那段代码里都必须有一句 setXxx 回填它。漏一个 = 那个开关读回来是默认值。
  const client = await readFile(CLIENT, 'utf8')

  const start = client.indexOf('const buildConfig = () => ({')
  assert.ok(start > 0, '找不到 buildConfig()')
  const end = client.indexOf('\n      })', start)
  const body = client.slice(start, end)

  // 取出 buildConfig() 里 comment: { ... } 那一段
  const cStart = body.indexOf('comment: {')
  assert.ok(cStart > 0, '找不到 buildConfig() 里的 comment 组')
  const cEnd = body.indexOf('}', cStart)
  // 子键 → 右值里的 state 变量名。
  // 三种写法都要认：`atOwner,`（简写）、`enabled: commentOn,`（直接引用）、
  // `perDay: Number(commentPerDay),`（包了一层 Number）。取最后一个标识符。
  const pairs = [...body.slice(cStart, cEnd).matchAll(/^ {10}([a-zA-Z]+)(?:: (.+?))?,?$/gm)]
    .map((m) => {
      const key = m[1]
      if (!m[2]) return { key, state: key }
      const ids = [...String(m[2]).matchAll(/[a-zA-Z_$][\w$]*/g)].map((x) => x[0])
      return { key, state: ids.length ? ids[ids.length - 1] : key }
    })
  assert.ok(pairs.length >= 6, `comment 组只解析出 ${pairs.length} 个子键，缩进可能变了`)

  // 加载配置那段：从第一处 setCommentOn( 起，向后取足够长的一段。
  // 不能拿 `cfg.comment` 当锚点——它第一次出现是在 setCommentOn 的参数里，
  // indexOf 会落在 setCommentOn 之后，把这一行本身漏掉。
  const loadAt = client.indexOf('setCommentOn(')
  assert.ok(loadAt > 0, '找不到加载配置里的 setCommentOn')
  const loadSeg = client.slice(loadAt, loadAt + 1500)
  const setterOf = (stateVar) => {
    const m = client.match(new RegExp(`const \\[${stateVar}, (set\\w+)\\] = useState`))
    return m ? m[1] : null
  }

  const missing = []
  for (const { key, state: stateVar } of pairs) {
    const setter = setterOf(stateVar)
    assert.ok(setter, `找不到 ${key}（state=${stateVar}）的 useState setter`)
    if (!loadSeg.includes(setter + '(')) missing.push(key)
  }
  assert.deepEqual(missing, [], `这些 comment 子键提交了却从不回填，开关读回来会是默认值：${missing.join(', ')}`)
})

test('白名单仍然挡得住"指向她本人"的键', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fish-p5d-'))
  try {
    const ctx = fakeCtx(root)
    ctx.cfg.connection = { requestRejection: () => null }
    registerObserve(ctx, { root })
    const route = ctx.routes.find((r) => String(r.path || '').endsWith('/config'))
    const body = JSON.stringify({ persona: { name: '小美' }, traits: { shy: 1 } })
    const req = {
      method: 'POST',
      url: '/dsh-fish-river/config',
      headers: { 'content-type': 'application/json' },
      on: (ev, fn) => { if (ev === 'data') fn(Buffer.from(body, 'utf8')); if (ev === 'end') fn() },
    }
    let status = 0
    let payload = null
    const res = { writeHead: (s) => { status = s }, end: (s) => { payload = JSON.parse(s || '{}') }, setHeader: () => {} }
    await route.handler(req, res)
    assert.equal(status, 400)
    // 报错会原样显示在界面上：得是人话，不能是「不允许修改：persona」那种开发者口吻。
    assert.match(payload.error, /这一版还不支持保存/, `报错要能看懂：${payload.error}`)
    assert.doesNotMatch(payload.error, /不允许修改/, '别再用「不允许修改」这种说法')
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('设置界面面向用户的文案里不出现男字旁的「他」', async () => {
  const src = await readFile(CLIENT, 'utf8')
  // 只扫字符串字面量，注释不算（注释里保留原话便于追溯）。
  //
  // 口径在 2026-10-24 改过：早期要求「她/他」都为零，是想让界面完全不用
  // 人称代词；后来用户在文案面板里亲手把 15 处「它」改成了「她」，等于
  // 选定了「她」这个写法。规则跟着用户的决定走 —— 现在只禁男字旁的「他」，
  // 「她」是选定写法，「它」留给真正指物的句子（AGENTS.md、事件流、插件）。
  const bad = []
  const re = /(['"`])((?:[^'"`\\\n]|\\.)*)\1/g
  let m
  while ((m = re.exec(src))) {
    // 例外：`其他/其它` 里的「他」是词素（意思是「别的」），不是人称代词。
    const shorn = m[2].replace(/其[他它]/g, '')
    if (/他/.test(shorn)) bad.push(m[2].slice(0, 40))
  }
  assert.deepEqual(bad, [], '面向用户的字符串里不许出现「他」')
})

test('own 层的 ops_* 能存进白名单，且 /tools 会说明「收窄挡不住它」（2026-10-29）', async () => {
  // 用户真机：想把 dsh-ops 的 ops_bash 写进白名单，输入框一直报「名字不存在」。
  // 原因是 knownToolNames 只收 restrictableNames，而 ops_* 注册在 agent 自身作用域。
  // 现在收 restrictable ∪ visible；但下给 restrict() 的仍然只有收得窄的那批。
  const root = await mkdtemp(join(tmpdir(), 'fish-p5e-'))
  try {
    rememberFromView({
      restrictableNames: new Set([...HER_TOOLS]),
      visible: new Map([...HER_TOOLS.map((n) => [n, {}]), ['ops_bash', {}]]),
    })
    const ctx = fakeCtx(root)
    ctx.cfg.connection = { requestRejection: () => null }
    registerObserve(ctx, { root })

    const tools = ctx.routes.find((r) => String(r.path || '').endsWith('/tools'))
    let payload = null
    const res = {
      writeHead: () => {},
      end: (s) => { payload = JSON.parse(s || '{}') },
      setHeader: () => {},
    }
    await tools.handler({ method: 'GET', url: '/dsh-fish-river/tools', headers: {} }, res)
    assert.ok(payload.known.includes('ops_bash'), '白名单校验必须认得这个名字')
    assert.deepEqual(payload.ownLayer, ['ops_bash'], 'own 层名单用来解释「加进来只是让守卫放行」')

    const config = ctx.routes.find((r) => String(r.path || '').endsWith('/config'))
    const body = JSON.stringify({ tools: { restrict: true, allow: ['ops_bash', 'read_image'] } })
    const req = {
      method: 'POST',
      url: '/dsh-fish-river/config',
      headers: { 'content-type': 'application/json' },
      on: (ev, fn) => { if (ev === 'data') fn(Buffer.from(body, 'utf8')); if (ev === 'end') fn() },
    }
    let status = 0
    let saved = null
    await config.handler(req, {
      writeHead: (s) => { status = s },
      end: (s) => { saved = JSON.parse(s || '{}') },
      setHeader: () => {},
    })
    assert.equal(status, 200, `ops_bash 该存得进去：${JSON.stringify(saved)}`)
    assert.deepEqual(saved.config.tools.allow, ['ops_bash', 'read_image'])
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('config 里留着一个早就不存在的工具名，不该让整页设置都存不进去（2026-10-31 issue #14）', async () => {
  // 用户那台机器：config.json 的 tools.allow 里有个裸的 `delete`（0.8.1）。
  // 设置页的自动保存是**整表提交**，于是改任何一个开关都会 400，横幅还说是
  // 「插件这一版还没接上它」——方向完全错了，而且他得手动翻进白名单框删名字才能解锁。
  const root = await mkdtemp(join(tmpdir(), 'fish-p5f-'))
  try {
    rememberFromView({
      restrictableNames: new Set([...HER_TOOLS]),
      visible: new Map([...HER_TOOLS.map((n) => [n, {}])]),
    })
    const ctx = fakeCtx(root)
    ctx.cfg.connection = { requestRejection: () => null }
    registerObserve(ctx, { root })
    const config = ctx.routes.find((r) => String(r.path || '').endsWith('/config'))

    const post = async (payload) => {
      const body = JSON.stringify(payload)
      const req = {
        method: 'POST',
        url: '/dsh-fish-river/config',
        headers: { 'content-type': 'application/json' },
        on: (ev, fn) => { if (ev === 'data') fn(Buffer.from(body, 'utf8')); if (ev === 'end') fn() },
      }
      let status = 0
      let out = null
      await config.handler(req, {
        writeHead: (s) => { status = s },
        end: (s) => { out = JSON.parse(s || '{}') },
        setHeader: () => {},
      })
      return { status, out }
    }

    // 整表提交（buildConfig 的形状），白名单里混一个这台机器上没有的名字 + 改一个无关设置
    const { status, out } = await post({
      tools: { restrict: true, allow: ['delete', 'read_image'] },
      daily: { events: 3 },
    })
    assert.equal(status, 200, `不该整表拒掉：${JSON.stringify(out)}`)
    assert.deepEqual(out.config.tools.allow, ['read_image'], '坏名字丢掉，好的留下')
    assert.deepEqual(out.droppedTools, ['delete'], '丢掉了哪些要原样告诉界面')
    assert.equal(out.config.daily.events, 3, '同一张表里别的设置必须照常存进去')
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('整张表全是坏名字时也只是白名单清空，不报错', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fish-p5g-'))
  try {
    rememberFromView({
      restrictableNames: new Set([...HER_TOOLS]),
      visible: new Map([...HER_TOOLS.map((n) => [n, {}])]),
    })
    const ctx = fakeCtx(root)
    ctx.cfg.connection = { requestRejection: () => null }
    registerObserve(ctx, { root })
    const config = ctx.routes.find((r) => String(r.path || '').endsWith('/config'))
    const body = JSON.stringify({ tools: { restrict: true, allow: ['delete', 'remove'] } })
    const req = {
      method: 'POST',
      url: '/dsh-fish-river/config',
      headers: { 'content-type': 'application/json' },
      on: (ev, fn) => { if (ev === 'data') fn(Buffer.from(body, 'utf8')); if (ev === 'end') fn() },
    }
    let status = 0
    let out = null
    await config.handler(req, {
      writeHead: (s) => { status = s },
      end: (s) => { out = JSON.parse(s || '{}') },
      setHeader: () => {},
    })
    assert.equal(status, 200)
    assert.deepEqual(out.config.tools.allow, [])
    assert.deepEqual(out.droppedTools, ['delete', 'remove'])
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

