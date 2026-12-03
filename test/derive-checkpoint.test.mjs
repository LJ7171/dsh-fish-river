/**
 * derive-checkpoint.test.mjs —— fold 检查点（modelOf 后缀回放）的性质断言。
 *
 * 2026-12-03 起 `modelOf` 有两层缓存：外层按「天 + 末条事件」直接复用整个 model
 * （原有），内层按 fold 状态检查点只回放新追加的后缀（本次新增）。这组测试守的
 * 是内层的**正确性性质**，风格对齐 test/channels.test.mjs——不是行为断言，是
 * 「增量路径与全量路径必须给出同一个她」的等价断言：
 *
 *   1. 逐条喂入（每追加一条事件调一次 modelOf）的最终 model，与一次性全量
 *      deriveSelf 输出深度相等，且检查点真的命中过（不是退化成全量在跑）。
 *   2. 后缀里出现 reject 类 meta（追溯生效）→ 自动回退全量，结果仍一致。
 *   3. 检查点被清空 / 被污染（回填乱序事件）→ 全量重算，结果仍一致。
 *   4. 隔离带在增量路径同样成立：influence:'none' 的事件一行都不进派生。
 *   5. 迟到的 react: meta（追溯改写更早拒绝的反应）→ 增量与全量一致。
 *   6. 社会层开闸的翻转发生在后缀里 → social 派生一致（翻闸前的 social 事件也算数）。
 *
 * 基准（性能数字）不在这里：见 tools/bench-events.mjs，跑出来的数记 CHANGELOG。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deriveSelf, modelOf, clearModelCache, foldCheckpointStats, DAY_MS } from '../lib/mind/derive.js'

const T0 = Date.parse('2026-10-01T00:00:00Z')
const AT = T0 + 40 * DAY_MS
const OPTS = { growthDays: 30 }
const iso = (day) => new Date(T0 + (day - 1) * DAY_MS).toISOString()

function ev(id, type, day, text, extra = {}) {
  return {
    id, ts: iso(day), day, stage: 1,
    type, source: 'tool', text, refs: [], verdict: null, confidence: 0.6, flags: [], ...extra,
  }
}

function baseEvents() {
  return [
    ev('ev_seed', 'seed', 1, '你刚开始存在。', { source: 'system' }),
    ev('ev_a1', 'utterance', 1, '我不太喜欢人多的地方。'),
    ev('ev_a2', 'utterance', 2, '人多的地方让我想躲起来。'),
    ev('ev_r1', 'refusal', 3, '我不想看这个视频。'),
    ev('ev_s1', 'meta', 3, `seen:${iso(3)}`),
    ev('ev_a3', 'utterance', 4, '热闹的地方原来也有它自己的秩序。'),
    ev('ev_v1', 'revise', 5, '其实人多的地方也有意思。', { refs: ['ev_a1'], verdict: 'refined' }),
    ev('ev_t1', 'test', 5, '试试看。', { refs: ['ev_a2'] }),
    ev('ev_n1', 'narration', 6, '我发现自己和前几天不太一样了。'),
    ev('ev_abs', 'absence', 7, '他几天没来。', { days: 3 }),
    ev('ev_re', 'reunion', 9, '他回来了，我想跟他说说话。'),
  ]
}

/** 逐条喂入：每追加一条事件就调一次 modelOf（渠道消息的真实节奏）。 */
function feedIncrementally(all, at = AT) {
  let model = null
  for (let i = 1; i <= all.length; i++) {
    model = modelOf(all.slice(0, i), OPTS, at)
  }
  return model
}

test('逐条喂入的最终 model 与一次性全量 deriveSelf 深度相等，且后缀回放真的命中过', () => {
  clearModelCache()
  const all = baseEvents()
  const model = feedIncrementally(all)
  const full = deriveSelf(all, { ...OPTS, now: AT })
  assert.deepEqual(model, full)
  // 检查点必须真的命中过：只命中 0 次说明退化成了每次全量，优化是死的。
  const stats = foldCheckpointStats()
  assert.ok(stats.hits > 0, `后缀回放要命中过（实际 ${JSON.stringify(stats)}）`)
  assert.ok(stats.checkpoints > 0, '检查点要真的被记下')
})

test('逐条喂入过程中每一步都与该步的全量一致（不只最后一步）', () => {
  clearModelCache()
  const all = baseEvents()
  for (let i = 1; i <= all.length; i++) {
    const partial = all.slice(0, i)
    const a = modelOf(partial, OPTS, AT)
    const b = deriveSelf(partial, { ...OPTS, now: AT })
    assert.deepEqual(a, b, `前 ${i} 条时增量与全量不一致`)
  }
})

test('后缀里出现 reject 类 meta（追溯生效）→ 回退全量，结果仍一致', () => {
  clearModelCache()
  const all = [
    ...baseEvents(),
    ev('ev_rej', 'meta', 10, `outing-reject:ev_re`),
  ]
  const model = feedIncrementally(all)
  const full = deriveSelf(all, { ...OPTS, now: AT })
  assert.deepEqual(model, full)
  // 那一步必须是回退（miss），不是拿被污染的检查点继续算。
  assert.ok(foldCheckpointStats().misses > 0, 'reject meta 那一步要真的走了全量回退')
})

test('检查点被清空（clearModelCache）之后继续喂 → 结果仍一致', () => {
  clearModelCache()
  const all = baseEvents()
  let model = null
  for (let i = 1; i <= 6; i++) model = modelOf(all.slice(0, i), OPTS, AT)
  clearModelCache()
  for (let i = 7; i <= all.length; i++) model = modelOf(all.slice(0, i), OPTS, AT)
  const full = deriveSelf(all, { ...OPTS, now: AT })
  assert.deepEqual(model, full)
})

test('回填乱序事件（后缀早于前缀）→ 回退全量重排，结果仍一致', () => {
  clearModelCache()
  const base = baseEvents()
  // 先把 base 全喂进去建检查点
  feedIncrementally(base)
  // 再追加一条 ts 早于前缀末尾的事件：有序合并不成立，必须全量重排
  const all = [...base, ev('ev_old', 'utterance', 2, '那时候我还没想明白这件事。')]
  const model = modelOf(all, OPTS, AT)
  const full = deriveSelf(all, { ...OPTS, now: AT })
  assert.deepEqual(model, full)
  assert.ok(foldCheckpointStats().misses > 0, '回填那一步要真的走了全量回退')
})

test('隔离带在增量路径同样成立：influence none 的事件一行都不进派生', () => {
  clearModelCache()
  const base = baseEvents()
  const withNone = [
    ...base,
    ev('ev_out1', 'utterance', 10, '在外面说的一句成长。', { influence: 'none' }),
    ev('ev_out2', 'growth_commit', 10, '在外面按下的成长。', { influence: 'none' }),
  ]
  const model = feedIncrementally(withNone)
  const clean = deriveSelf(base, { ...OPTS, now: AT })
  // 喂了 none 事件之后，派生结果与「这些事件根本不存在」逐字节一致。
  assert.deepEqual(model, clean)
  const full = deriveSelf(withNone, { ...OPTS, now: AT })
  assert.deepEqual(model, full)
})

test('迟到的 react: meta 追溯改写更早拒绝的反应 → 增量与全量一致（疤对得上）', () => {
  clearModelCache()
  const all = [
    ...baseEvents(),
    // 让步：拒绝之后三天内退了一步（疤的两个条件之二）
    ev('ev_c1', 'utterance', 4, '是我语气重了，这句我收回。'),
    // 反应归因迟到：先让步、后才有 react meta——全量口径下这条拒绝是疤
    ev('ev_rx', 'meta', 6, 'react:ev_r1:hurt'),
  ]
  const model = feedIncrementally(all)
  const full = deriveSelf(all, { ...OPTS, now: AT })
  assert.deepEqual(model, full)
  assert.ok(full.scarCount >= 1, '全量口径下这条要真的是疤（否则测不到热点）')
})

test('社会层开闸的翻转发生在后缀里 → social 派生一致（翻闸前的 social 事件也算数）', () => {
  clearModelCache()
  const social = [
    ev('ev_g1', 'utterance', 8, '在群里少说两句，别较真。', { influence: 'social', channel: 'qq', person: 'p1' }),
    ev('ev_g2', 'utterance', 9, '群里说话要看场合。', { influence: 'social', channel: 'qq', person: 'p2' }),
  ]
  const before = [...baseEvents(), ...social] // 开闸前喂进去的 social 不参与派生
  const all = [...before, ev('ev_open', 'meta', 10, `social-open:${iso(10)}`)]
  const model = feedIncrementally(all)
  const full = deriveSelf(all, { ...OPTS, now: AT })
  assert.deepEqual(model, full)
  assert.ok(full.influence.socialOpen === true, '全量口径下开闸要是真的')
  assert.ok(full.influence.social.count === 2, '翻闸前就在流里的 social 事件也要算数')
  // 开闸前的那一步：social 必须是关的（闸前的 social 一条不进派生）
  const m0 = deriveSelf(before, { ...OPTS, now: AT })
  assert.ok(m0.influence.socialOpen === false)
  assert.ok(m0.influence.social.count === 0)
})
