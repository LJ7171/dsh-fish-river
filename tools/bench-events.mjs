/**
 * bench-events.mjs —— 事件流派生的性能基准（2026-12-03 引入）。
 *
 * 背景：事件流只追加、永不归档（AGENTS §5），deriveSelf / readEvents 的成本随
 * 养成时长线性涨。这份脚本造 2 万 / 5 万条合成事件，量三个数，给优化前后对照：
 *
 *   1. readEvents 冷读   —— 进程重启后第一次全量 JSON.parse 的成本
 *   2. 全量 deriveSelf   —— 没有检查点时每追加一条事件的成本
 *   3. 增量 modelOf      —— 检查点路径下每追加一条事件的成本（只 fold 新后缀）
 *
 * 直跑：`node tools/bench-events.mjs`。不进测试套件（计时断言在 CI 满载下会抖，
 * 见 test/derive.test.mjs 里那条「不是二次增长」的教训——那里只断言增长形状，
 * 这里才报绝对数字）。零依赖，只用 node 内置。
 *
 * 两个读数前提（2026-12-03 首跑就量出来的事实，别误读）：
 *   - 合成文本是**随机汉字串**——对倒排剪枝最不利的分布（几乎没有高频共现的
 *     二元组，dfCap 剪不掉东西）。真实中文聊天的高频字会大量撞上 dfCap 被
 *     剪掉，实际耗时显著低于这里报的数。这里的数是「最坏分布」的基线。
 *   - 首跑的对照结论：增量 modelOf ≈ 全量 deriveSelf——检查点省掉的
 *     （fold 主循环 + 语料重建 + react 全量正则）在大语料下只占零头，
 *     大头是 finishModel 每次现算的显著性评分与 tensions（语义上不可缓存，
 *     见 lib/mind/derive.js finishModel 的头注）。将来若要真正把追加一条的
 *     成本降下来，要动的是 finish 的口径，那是一次产品级讨论，不是这里的缓存。
 */

import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { readEvents } from '../lib/core/store.js'
import { deriveSelf, modelOf, clearModelCache } from '../lib/mind/derive.js'

const DAY_MS = 86_400_000
const T0 = Date.parse('2026-10-01T00:00:00Z')
const CHARS = '的一是了我不人在他有这个上们来到时大地为子中你说生国年着就那和要她出也得里后自以会家可下而过天去能对小多然于心学么之都好看起发当没成只如事把还用第样道想作种开美总从无情己面最女但现前些所同日手又行意动方期它头经长儿回位分爱老因很给名法间斯知世什两次使身者被高已亲其进此话常与活正感'

function mulberry(a) {
  return function next() {
    a |= 0
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 合成一条真实形状的事件流：seed 打头，后面绝大多数是 utterance，掺少量
 * revise / refusal / meta(seen:) / reunion。id 用真 ULID 形状（前 10 位时间递增），
 * 让 idTime / orderEvents 走生产路径。
 */
function synthetic(n) {
  const out = []
  const rnd = mulberry(20261203)
  for (let i = 0; i < n; i++) {
    const day = 1 + Math.floor((i / n) * 30)
    const ts = new Date(T0 + (day - 1) * DAY_MS + i).toISOString()
    const id = `01J${String(i).padStart(10, '0')}${String(i).padStart(13, '0')}`
    const len = 10 + Math.floor(rnd() * 30)
    let text = ''
    for (let k = 0; k < len; k++) text += CHARS[Math.floor(rnd() * CHARS.length)]
    const roll = rnd()
    let type = 'utterance'
    if (i === 0) type = 'seed'
    else if (roll < 0.04) type = 'revise'
    else if (roll < 0.08) type = 'refusal'
    else if (roll < 0.12) type = 'meta'
    else if (roll < 0.14) type = 'reunion'
    if (type === 'meta') text = `seen:${ts}`
    if (type === 'revise') text = `其实${text}`
    out.push({ id, ts, day, stage: 1, type, source: 'tool', text, refs: [], verdict: null, confidence: 0.6, flags: [] })
  }
  return out
}

function best(fn, runs = 3) {
  let b = Infinity
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now()
    fn()
    b = Math.min(b, performance.now() - t0)
  }
  return b
}

/** async 版：计时必须把 await 包进去，否则量到的是「发起」而不是「完成」，
 *  且几轮并发读写同一份文件会互相截断（2026-12-03 首跑踩过：50k 条数对不上）。 */
async function bestAwait(fn, runs = 3) {
  let b = Infinity
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now()
    await fn()
    b = Math.min(b, performance.now() - t0)
  }
  return b
}

async function benchReadEvents(n) {
  const dir = await mkdtemp(join(tmpdir(), 'fish-bench-'))
  try {
    const lines = synthetic(n).map((e) => JSON.stringify(e)).join('\n') + '\n'
    const file = join(dir, 'events.jsonl')
    await writeFile(file, lines, 'utf8')
    // readEvents 的缓存按 stat 失效：每次计时前重写一遍文件（内容同、mtime 变），
    // 否则第二次起全是缓存命中，量出来的是 0.1ms 的假数。
    await readEvents(dir)
    // 注意必须 await：return 一个未 settle 的 promise 时 finally 会先跑，
    // rm(dir) 会把还在读的目录删掉——首跑的「条数不对」就是它。
    return await bestAwait(async () => {
      await writeFile(file, lines, 'utf8')
      const r = await readEvents(dir)
      if (r.events.length !== n) throw new Error(`readEvents count ${r.events.length} != ${n}, skipped=${r.skipped}`)
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function main() {
  for (const n of [20_000, 50_000]) {
    const events = synthetic(n)
    const growthDays = 30
    const at = T0 + 40 * DAY_MS

    const coldReadMs = await benchReadEvents(n)
    deriveSelf(events, { growthDays, now: at }) // 预热
    // 50k 的全量 derive 要几十秒一次，只跑一轮（20k 取三轮最小值压抖动）。
    const fullMs = best(() => deriveSelf(events, { growthDays, now: at }), n >= 50_000 ? 1 : 3)

    // 增量：检查点建在 n-appends 处，量「每追加一条事件、调一次 modelOf」的平均成本。
    // 追加条数随规模收着给——finishModel 的重分析每次现算且随语料涨，
    // 追加太多条只会把时间花在重复的全量分析上，不代表单条追加的成本。
    clearModelCache()
    const appends = n >= 50_000 ? 2 : 5
    const cut = Math.max(1, n - appends)
    modelOf(events.slice(0, cut), { growthDays }, at)
    const tail = events.slice(cut)
    const t0 = performance.now()
    for (let i = 1; i <= tail.length; i++) modelOf(events.slice(0, cut + i), { growthDays }, at)
    const incrAvgMs = (performance.now() - t0) / tail.length

    console.log(`事件 ${n} 条：readEvents 冷读 ${coldReadMs.toFixed(1)}ms · 全量 deriveSelf ${fullMs.toFixed(1)}ms · 增量 modelOf 平均 ${incrAvgMs.toFixed(2)}ms/条`)
  }
  clearModelCache()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})