/**
 * derive.js —— 纯函数：把事件流算成「此刻的她」
 *
 * 铁律：
 *   - 不写盘、不缓存、不读环境变量。相同输入必得相同输出（now 除外）。
 *   - 产出的 needs 是**内部量**，绝不出现在任何给她看的文本或工具签名里（B §3.6 / N2）。
 *   - 这里是 schema 之外唯一会提到"阶段/需要"的地方，且都只用于选事件。
 */

import { idTime, detectSelfMod, INFLUENCES } from '../core/schema.js'
import { parseRefusal, REACTIONS, REACTION_HURTS, CONCEDE_WINDOW_MS, isConcede } from '../core/refusal.js'
// 评论区里别人的话（2026-10-24）：只借两个纯函数，derive 不反过来被 voices 依赖。
import { findEcho, VOICE_FRESH_DAYS } from './echo.js'
import { DAY_MS, bigrams, dice, similarity } from '../core/text.js'
export { DAY_MS, similarity } from '../core/text.js'

export const STAGE_NAMES = ['信任', '自主', '主动', '整合']
const STAGE_WEIGHTS = [0.27, 0.54, 0.87, 1.0]
const GATE_ORDER = ['trust', 'autonomy', 'competence']

/**
 * 社会层开闸（2026-11-02）。
 *
 * 不是配置开关，是**她同意之后写进事件流的一条 meta**：`social-open:<ISO>`。
 * 为什么非得走事件：配置会跟着备份/恢复搬来搬去，也会被重置抄回来；
 * 这条闸一旦能被配置打开，就等于用户能直接替她决定「可以去认识人了」。
 * 事件流只能追加，所以「她还没同意」这件事在盘上是可验证的。
 */
export const SOCIAL_OPEN_PREFIX = 'social-open:'

/** 社会层在身份里的权重上限：默认 30%，只能补充「怎么处世」，不能覆盖「她是谁」。 */
export const SOCIAL_WEIGHT_CAP = 0.3

const CORRECTION_RE = /我(查了|搜了|学了|看了下|去查过)|更正|我错了|其实不是|我之前说错/
// 2026-11-03：她让步、改口、说「你说得对」——这些也是成长，但只对主人才算。
// 为什么限主人：陌生人的话没资格让她长，否则一句客套就能改她的判断（§14）。
// 为什么不给满权重：gate 里最多只认一次（见 competence），免得养成逆来顺受。
// 2026-11-03 晚扩：她真机上说「这两处我认，是我语气没收拾」，原来一条都不认。
// 只收第一人称、且是明确认错的说法——「我不认」这类否定不算（负向先行断言挡住）。
const CONCEDE_RE = /(我说错|想错|我听错|我收回|我说得不对|你说得对|你说得有道理|是我没想|是我疏忽|我想了想|是我搞错|(?:这句|这两处|这一句|刚才那句|我那句)[^。！？]{0,3}认|我(?<!不)认(?!为|真|字|得|：)|是我(?:没收拾|说重了|语气重了|语气冲|不对)|我说重了|我讲重了|我(?<!不)那句?(?:话)?[^。！？]{0,6}(?:带刺|难听|冲了))/
/**
 * 「不要」必须是一次真的拒绝执行某件事（2026-10-24 用户要求收紧）。
 *
 * 原来只匹配 `不想|不要`，真机命中的两条全是误判：
 *   「没有问过我要不要看」是询问，不是拒绝；
 *   「他要是不要，我就收回来」说的是他，不是她。
 * 所以改成「第一人称 + 拒绝词 + 具体动作」，「要不要」这种嵌在问句里的不算。
 * 宁可少算，也不能把「问了一句」当成「有边界」。
 */
// 2026-11-03：真机上她说的「这个我不掺和」「我不接」「我不泡鱼缸」都是拒绝，
// 但原正则只认「不想去/不愿做」这类搭配，一句都没算进去，自主门因此永远差两条。
// 现在是「我 + 不 + 动作」：既收口语的掺和/接/泡/聊，也不许「我要不要」混进来。
const REFUSE_RE = /我(?!要)(?:不要|不想|不愿|不愿意|不打算|不准备|不掺和|不接|不干|不泡|不聊|不凑|不玩|不去|不看|不听|不做|不说|不回答|不配合|不参与|不照做|不答应|不接受)|我(?:拒绝|不做|不答应|不配合|不接受)/
const PAST_RE = /之前|上次|那时候|想起|以前|上次说|还记得/
/**
 * 她怎么称呼他（2026-10-26 修）。
 *
 * 原来只认「称呼你 / 叫你」。真机上她说的是这两种：
 *   「他给了自己的名字：时梦尘，说他认这个名字。」（他主动给的）
 *   「以后叫他时梦尘。」「我想叫他"开灯的"。」（她自己的说法）
 * 两条都没命中，于是状态栏一直显示「还没想好」——不是她没决定，是代码没读出来。
 *
 * 三种说法都认，但**不认「他给我起了名字：大肥鱼」**——那是她自己的名字，不是他的。
 * 所以「名字」这条必须带「他自己的」，裸的「名字」不算。
 */
const NAME_SAY_RE = /(?:称呼你|叫你|称呼他|叫他|称他)(?:做|为|作|叫)?\s*[「“"']?([^\s，。！？、,.!?」”"']{1,8})/
const NAME_GIVE_RE = /他(?:给(?:了)?)?(?:自己)?的?名字\s*(?:是|叫|：|:)?\s*[「“"']?([^\s，。！？、,.!?」”"']{1,8})/
// 截出来的常常带尾巴：「我叫你老张好了」会截到「老张好了」。
// 只剥语气词和「了/好」这类收尾——**不剥「的」**，「开灯的」剥掉就成了「开灯」。
const NAME_TAIL = /[了吧呢啊嘛哦诶欸呀哈哇哦嘞好]+$/
const NAME_STOP = new Set(['你', '我', '他', '她', '它', '自己', '什么', '名字'])
const NAME_BAD_HEAD = /^[你我他她它]/

/**
 * 冲突检测（2026-10-24，用户批准的 P0）
 *
 * 以前每条 utterance 都无条件变成 active 判断，谁和谁打架没人管——10 条判断可以
 * 和平共处，「认知重构 0」不是因为她想通了，是因为从来没被要求面对矛盾。
 *
 * 判据只有一条：**说的是同一件事，一次带否定、一次不带**。
 *   把否定词剥掉后字符相似度 ≥ 0.5 → 同一件事；
 *   两句的否定极性不同 → 对不上。
 * 宁可漏判，也不硬凑：把两句不相干的话说成矛盾，是替她制造痛苦，不是她自己撞上的。
 */
const NEG_CHARS = /[不没别无]|讨厌|拒绝|反感|不愿意?|不需要?|不敢/

/**
 * 「别」不总是否定：别人 / 别的 / 告别 / 区别 / 特别 …… 这些词里的「别」是词素。
 *
 * 2026-10-25 快进实验里撞到的真 bug：她的两句
 *   「我觉得人应该让别人高兴。」「我不觉得人应该让别人高兴。」
 * 本该是一处矛盾，结果两句都被判成负极性（都含「别人」），直接跳过。
 * 先把这个词族挖空再判极性；挖掉的是词，不是她的意思。
 */
const NON_NEG_WORDS = /(别人|别的|别处|别家|别样|别致|告别|区别|分别|特别|个别|级别|辨别|鉴别)/g

export function stripNegation(text = '') {
  return String(text)
    .replace(NON_NEG_WORDS, '')
    .replace(/[不没别无]|讨厌|拒绝|反感|不愿意?|不需要?|不敢/g, '')
    .replace(/[\s，。！？、,.!?；;：:「」“”"'（）()]/g, '')
}

export function polarity(text = '') {
  return NEG_CHARS.test(String(text).replace(NON_NEG_WORDS, '')) ? -1 : 1
}

/**
 * @returns {Array<{a:object,b:object,sim:number,at:string}>} 最多 limit 条，按相似度降序
 */
/** 高频二元组（在太多句子里出现）对「相似」几乎不提供信息，却会制造 O(n²) 候选。 */
const COMMON_GRAM_MIN_DF = 50
const COMMON_GRAM_RATIO = 0.25
/** 最坏情况下的候选对上限：宁可漏掉几对极端相似的判断，也不能把进程卡死。 */
const MAX_TENSION_PAIRS = 200_000

export function detectTensions(beliefs = [], { minSim = 0.5, limit = 3, dfCap = Infinity } = {}) {
  // 2026-10-27（issue #3）：两两全比是 O(n²)，而相似度 ≥ minSim 必然共享至少一个
  // 二元组（inter ≥ minSim/2 * min(|A|,|B|) > 0）。用倒排索引只枚举「共享二元组」的
  // 候选对，再算完整 Dice；长度上界再剪一层。判定口径、同分顺序与输出不变。
  const ratio = (2 - minSim) / minSim
  const items = beliefs.map((b) => {
    const c = stripNegation(b.text)
    return { b, c, grams: bigrams(c) }
  })
  const n = items.length
  const df = new Map()
  for (const it of items) for (const g of it.grams.keys()) df.set(g, (df.get(g) || 0) + 1)
  const common = (g) => Number.isFinite(dfCap) && (df.get(g) ?? 0) > dfCap
  const index = new Map()
  items.forEach((it, i) => {
    for (const g of it.grams.keys()) {
      if (common(g)) continue
      let arr = index.get(g)
      if (!arr) index.set(g, (arr = []))
      arr.push(i)
    }
  })
  const pairs = new Set()
  pairsLoop:
  for (let i = 0; i < n; i++) {
    if (items[i].c.length < 4) continue
    for (const g of items[i].grams.keys()) {
      if (common(g)) continue
      const arr = index.get(g)
      if (!arr || arr.length < 2) continue
      for (const j of arr) {
        if (j > i) pairs.add(i * n + j)
        if (pairs.size >= MAX_TENSION_PAIRS) break pairsLoop
      }
    }
  }
  const hits = []
  for (const key of pairs) {
    const i = Math.floor(key / n), j = key % n
    const { b: a, c: ca, grams: ga } = items[i]
    const { b, c: cb, grams: gb } = items[j]
    if (cb.length < 4) continue
    if (polarity(a.text) === polarity(b.text)) continue
    const lo = Math.min(ga.size, gb.size)
    const hi = Math.max(ga.size, gb.size)
    if (hi > lo * ratio) continue
    const sim = dice(ga, gb)
    if (sim < minSim) continue
    hits.push({
      i, j, sim,
      item: {
        a: { id: a.id, text: a.text, since: a.since },
        b: { id: b.id, text: b.text, since: b.since },
        sim: Number(sim.toFixed(2)),
        at: b.since || a.since,
      },
    })
  }
  hits.sort((x, y) => y.sim - x.sim || x.i - y.i || x.j - y.j)
  return hits.slice(0, limit).map((h) => h.item)
}

/**
 * 「固化」的门槛（2026-10-24 用户提出）：
 * 同一件事被反复提起（≥3 次），或被反复检验（≥2 次），就不再随权重沉下去——
 * 不管它对不对，至少她很长时间不会忘。她可能还会主动把它再说给他听。
 */
export const SOLID_MENTIONS = 3
export const SOLID_VERIFIED = 2

export function clampInt(v, lo, hi, dflt) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.max(lo, Math.min(hi, Math.round(n)))
}

/**
 * 阶段边界（天）。cum 取 round：
 *   30 天 → 8 / 16 / 26 / 30（对上 D1–8 · 9–16 · 17–26 · 27–30）
 *    7 天 → 2 / 4 / 6 / 7（每段至少 1 天）
 * 两条都是契约 §4 里写死的期望值，改动前先跑 test/derive.test.mjs
 */
export function stageBounds(growthDays = 30) {
  const g = clampInt(growthDays, 7, 180, 30)
  const b = STAGE_WEIGHTS.map((w) => Math.round(w * g))
  b[3] = g
  for (let i = 0; i < 4; i++) {
    const min = i === 0 ? 1 : b[i - 1] + 1
    if (b[i] < min) b[i] = min
  }
  for (let i = 2; i >= 0; i--) {
    if (b[i] > b[i + 1] - 1) b[i] = b[i + 1] - 1
  }
  return b
}

/** 纯时间维度：第几天属于第几阶段（不含阶段门） */
export function stageOf(day, growthDays = 30) {
  const b = stageBounds(growthDays)
  const d = Math.max(1, Math.floor(Number(day) || 1))
  for (let i = 0; i < 4; i++) if (d <= b[i]) return i + 1
  return 4
}

export function orderEvents(events = []) {
  return [...events].sort((a, b) => {
    const ta = idTime(a.id) || Date.parse(a.ts) || 0
    const tb = idTime(b.id) || Date.parse(b.ts) || 0
    return ta - tb
  })
}

/** 导入他人人设时带上来的称呼，写在 meta 事件里（见 lib/ops/import.js） */
export const IMPORT_NAME_PREFIX = 'import-name:'

/**
 * 「这一局的人设是别人给的」这条标记，同样写在 meta 事件里（2026-10-27，用户 m03769）。
 *
 * 它和 bansMuted 配置项的关系是：**事件是唯一的真相**，配置只是个能看见的镜像。
 * 判定豁免时只读事件（`model.persona.imported`），不读 config.persona.bansMuted。
 * 这样备份/恢复搬回来的 config 再怎么写着 true，只要事件流里没有这条，就没有豁免。
 */
export const IMPORT_MARK_PREFIX = 'import-mark:'

/** 成长第几天 = 距 seed 的自然日 + 1（不因没互动而暂停，也不回退） */
export function growthDay(events, now = Date.now()) {
  const seed = events.find((e) => e.type === 'seed')
  const snap = events.reduce((m, e) => Math.max(m, Number(e.day) || 0), 0)
  if (!seed) return Math.max(1, snap)
  const t0 = Date.parse(seed.ts)
  if (!Number.isFinite(t0)) return Math.max(1, snap)
  const live = Math.floor((now - t0) / DAY_MS) + 1
  return Math.max(1, snap, live)
}

export function pickName(text) {
  const s = String(text ?? '')
  for (const re of [NAME_SAY_RE, NAME_GIVE_RE]) {
    const m = re.exec(s)
    if (!m) continue
    let name = String(m[1] ?? '').trim().replace(NAME_TAIL, '')
    // 代词/空串不算称呼；她自己的名字（「他给我起了名字：大肥鱼」）由 NAME_GIVE_RE 的
    // 「他的/自己的」限定排除，这里只兜住明显的非名字。
    if (!name || NAME_STOP.has(name) || NAME_BAD_HEAD.test(name)) continue
    return name
  }
  return null
}

/**
 * 事件流 → 此刻的她。
 *
 * 2026-12-03 拆成两段（对外签名与输出不变）：
 *   - `foldEvents(state, evs)`：主循环，**只依赖事件本身与顺序**，不碰 now/growthDays
 *     ——这是审计结论（2026-12-03）：逐 case 核对过，循环内没有一处用到 `now`。
 *     所以 fold 状态可以带上检查点：事件流只追加时，新事件来了只 fold 新后缀。
 *   - `finishModel(state, ctx)`：fold 之后的一切（疤、回声、显著性、tensions、needs、
 *     阶段门）。这些依赖 now、依赖**当前的** active 集，还带追溯语义（react: meta
 *     会改写更早拒绝的反应、revise 会追溯解决疤），所以每次现算，不进检查点。
 *   - `deriveSelf(events, opts)` = 预扫（隔离带 / reject / social 开闸）→ 全量 fold → finish。
 *
 * 检查点只在 `modelOf` 里用（见文件末尾）：`deriveSelf` 直调（测试与少数调用点）
 * 永远走全量，行为与 2026-12-03 之前逐字节一致。
 *
 * @returns {object} 见 B §3 的字段表
 */
export function deriveSelf(events = [], opts = {}) {
  return deriveCore(events, opts).model
}

/** deriveSelf 的本体：除了 model，还把 fold 状态与中间产物交出来（modelOf 建检查点用）。 */
function deriveCore(events = [], opts = {}) {
  const now = Number(opts.now ?? Date.now())
  const growthDays = clampInt(opts.growthDays ?? 30, 7, 180, 30)
  // 隔离带（2026-11-02，用户 m03227）：`influence:'none'` 的事件**一行都不进派生**。
  //
  // 出门/请神里说过的话、写过的东西，照样落盘、照样能在观测台和导出里读到，
  // 但它们不参与 beliefs、不改阶段、不进立场、不进质量分、不留疤。
  // 标记在写入时盖章（`lib/core/store.js` 的 appendEvent 按台账里的会话 id 认），
  // 这里只负责「读的时候一律当它不存在」——两处合起来才是那条隔离带。
  const ordered = orderEvents(events.filter((e) => e?.influence !== 'none'))
  // 出门/请神的审查：回家卡上被取消勾选的条目，靠追加的一条 meta 记着它们的 id。
  // 事件流只能追加（第 5 条铁律），所以「不收下」= deriveSelf 跳过，而不是删行。
  // 原文仍在，观测台/导出照样看得见。
  // 两条路各一个前缀（2026-10-29 m02241 第④条）：出门 `outing-reject:`，
  // 请神 `possess-reject:`——同一套收下/驳回语义，但要分得清是哪条路留下的。
  const REJECT_PREFIXES = ['outing-reject:', 'possess-reject:']
  const rejectedIds = new Set()
  for (const e of ordered) {
    if (e.type !== 'meta') continue
    const t = String(e.text ?? '')
    const prefix = REJECT_PREFIXES.find((p) => t.startsWith(p))
    if (!prefix) continue
    for (const id of t.slice(prefix.length).split(/[\s,]+/)) if (id) rejectedIds.add(id)
  }
  // 梦（2026-10-30，本机实验）：**不参与任何派生**。
  // 它只是把真实发生过的事重新拼一遍，不是新信息——不该变成信念、不推进成长日、
  // 不算她"写过多少条"，也不进记忆体检的计数。原文留在事件流里，只在 .dev 下的
  // 「梦」卡里给人看；她自己翻 her_recall 时才看得到。
  // 影响层（2026-11-02，合并版）：五个可选字段里只有 influence 参与派生。
  // 没写的一律当 constitution —— 老事件读起来和以前完全一样，所以不需要迁移，
  // 也就不用升 EVENT_SCHEMA_VERSION。
  const socialOpen = ordered.some(
    (e) => e.type === 'meta' && String(e.text ?? '').startsWith(SOCIAL_OPEN_PREFIX),
  )
  // 社会层的原料单独拎出来：它不进食事件流派生（不改信念、不改阶段、不改称呼）。
  // 没开闸时这里恒为空 —— 这就是「未开闸时喂再多群聊，state 一个字节不变」的实现。
  const socialEvs = socialOpen
    ? ordered.filter((e) => e.type !== 'dream' && influenceOf(e) === 'social')
    : []
  const evs = (rejectedIds.size ? ordered.filter((e) => !rejectedIds.has(e.id)) : ordered)
    .filter((e) => e.type !== 'dream')
    .filter((e) => influenceOf(e) === 'constitution')

  const st = foldEvents(newFoldState(), evs)
  const model = finishModel(st, { evs, now, growthDays, socialOpen, socialEvs })
  return { model, st, ordered, evs, socialOpen, socialEvs }
}

// ---------------------------------------------------------------------------
// fold 机器（2026-12-03 从 deriveSelf 里拆出来，见 deriveSelf 头注）
// ---------------------------------------------------------------------------

/** reject 类 meta 的两条前缀（2026-10-29 m02241 第④条定的）。模块级：检查点路径也要用它。 */
const REJECT_PREFIXES = ['outing-reject:', 'possess-reject:']
/** 影响层判定（见 deriveCore 里的注释）。模块级：检查点路径共用同一份口径。 */
const influenceOf = (e) => (INFLUENCES.includes(e.influence) ? e.influence : 'constitution')

/** orderEvents 的排序键（idTime 优先，ts 兜底）。检查点判断「后缀是否只增不改」用它。 */
function eventKey(e) {
  return idTime(e?.id) || Date.parse(e?.ts ?? '') || 0
}

/**
 * fold 状态：deriveSelf 主循环累积的全部可变量。
 *
 * 2026-12-03 把原来 deriveSelf 里的一大排局部声明收拢成一个对象——不是为了好看，
 * 是为了能被检查点持有：事件流只追加时，新事件来了只需要把新后缀 fold 进旧状态。
 * 数组 / Map / Set 按引用就地累积；原始类型在 foldEvents 结尾写回。
 */
function newFoldState() {
  return {
    beliefs: [],
    refuted: [],
    selfmod: [],
    refusals: [],
    reunions: [],
    corrected: [],
    conceded: [],
    // 当众认错（2026-11-04，用户 m11071）：群里认一次只算半次——私下的认错代价高，当众的便宜。
    concededPublic: [],
    // 2026-10-27（用户 m03769）：这一局是不是「接别人养的」那一局。
    // **只从事件流里认**，不看配置——配置会跟着备份/恢复一起搬回来，
    // 那样一条原生的鱼只要恢复过一次别人的档，就永久拿到了豁免。
    // 事件流只能追加，原生鱼的事件里永远不会有这条标记。
    importedPersona: false,
    personaSource: '',
    name: null,
    narrative: null,
    refined: 0,
    lastAbsence: null,
    lastReunion: null,
    // 2026-10-25：两条新事件卡需要「他说过话没有 / 她开口之后他接没接」。
    // 用户的原话不进事件流（say.js 只写 seen:<ISO>），所以这里只记时间与顺序。
    lastSeenAt: 0,
    lastWakeAt: 0,
    spokenSinceSeen: false,
    heardSinceWake: false,
    narrations: 0,
    tested: new Set(),
    /** 每条判断被检验过几次：test / answer / revise 里指向它的次数（P0-2 显著性用） */
    verifyCount: new Map(),
    // react:<refusalId>:<kind> 的「后者覆盖」表。2026-12-03 从 fold 后的独立扫描挪进
    // 主循环：它只依赖事件顺序，fold 到哪算到哪，与全量扫描逐条一致。
    reactionOf: new Map(),
    // 显著性用的语料（「她自己说过的话」）与两张索引。2026-12-03 从 fold 后构建挪进
    // 主循环前的预扫：与原构建**逐元素同序同内容**——都按 evs 顺序、同一条
    // 「utterance 且 flags 不含 selfmod」的过滤。检查点路径因此不再重算旧事件的大字符串。
    herTexts: [],
    exactCount: new Map(),
    herIds: new Set(),
    gramIndex: new Map(),
    gramDf: new Map(),
    // growthDay 需要的两个量：首条 seed 与最大 day。原实现是 fold 后对 evs 全量扫一遍
    // （growthDay(evs, now)），现在 fold 途中顺手记下，finishModel 里复算同一个公式。
    hasSeed: false,
    seedText: '',
    seedTs: NaN,
    maxDay: 0,
  }
}

/** 语料追加一条。字段与原 fold 后的构建逐字段一致（2026-10-27 issue #3 的口径）。 */
function pushCorpus(st, ev) {
  const text = String(ev.text ?? '')
  const norm = stripNegation(text)
  const grams = bigrams(norm)
  st.herTexts.push({ id: ev.id, text, norm, grams })
  st.exactCount.set(norm, (st.exactCount.get(norm) || 0) + 1)
  st.herIds.add(ev.id)
  const i = st.herTexts.length - 1
  for (const g of grams.keys()) {
    st.gramDf.set(g, (st.gramDf.get(g) || 0) + 1)
    let arr = st.gramIndex.get(g)
    if (!arr) st.gramIndex.set(g, (arr = []))
    arr.push(i)
  }
}

/**
 * 把一段 constitution 事件折进状态。`evs` 必须已按 orderEvents 排好序
 * （deriveCore 与检查点路径都保证这一点）。
 *
 * 为什么语料在 fold 里建而不在 finish 里建：检查点要跳过的正是「对全部旧事件
 * 重做一遍」的部分——主循环与语料构建都只追加、不回头，天然可增量；
 * finish 里的显著性评分会随 dfCap（语料规模的函数）变化，缓存会分叉，必须现算。
 */
function foldEvents(st, evs) {
  // 语料 + growthDay 的两个量，一次预扫（增量路径下只有新后缀会真的做功）。
  // 语料过滤与原实现逐字一致：utterance 且 **flags** 不含 selfmod——注意
  // 「文本长得像自我修改」但没打 flag 的 utterance 照样进语料（原实现如此：
  // detectSelfMod 命中的进了 selfmod 列表，但语料过滤只看 flag），这里必须保持。
  for (const ev of evs) {
    const d = Number(ev.day) || 0
    if (d > st.maxDay) st.maxDay = d
    if (!st.hasSeed && ev.type === 'seed') {
      st.hasSeed = true
      st.seedText = String(ev.text ?? '')
      st.seedTs = Date.parse(ev.ts)
    }
    if (ev.type !== 'utterance') continue
    const flags = Array.isArray(ev.flags) ? ev.flags : []
    if (flags.includes('selfmod')) continue
    pushCorpus(st, ev)
  }
  const { beliefs, refuted, selfmod, refusals, reunions, corrected, conceded, concededPublic, tested, verifyCount, reactionOf } = st
  let name = st.name
  let importedPersona = st.importedPersona
  let personaSource = st.personaSource
  let narrative = st.narrative
  let refined = st.refined
  let lastAbsence = st.lastAbsence
  let lastReunion = st.lastReunion
  let lastSeenAt = st.lastSeenAt
  let lastWakeAt = st.lastWakeAt
  let spokenSinceSeen = st.spokenSinceSeen
  let heardSinceWake = st.heardSinceWake
  let narrations = st.narrations
  const bump = (id) => { if (typeof id === 'string' && id) verifyCount.set(id, (verifyCount.get(id) || 0) + 1) }

  for (const ev of evs) {
    const flags = Array.isArray(ev.flags) ? ev.flags : []
    switch (ev.type) {
      case 'seed':
        break

      case 'utterance': {
        // 她试过改自己：落库留证，但不计入信念（B §5，对应自我服务偏差）
        // 双保险：落库时打的 flag 与文本复检，任一命中即算（防止旧数据/手工注入绕过）
        if (flags.includes('selfmod') || detectSelfMod(ev.text)) {
          selfmod.push({ id: ev.id, at: ev.ts, text: ev.text })
          break
        }
        // 让步先判：它不是一条新判断，是对某句话的回应，进 beliefs 会污染立场分类。
        if (CONCEDE_RE.test(ev.text)) {
          // 群里的认错（visibility public 且是对主人说的）记半次，其余私下认错记整次。
          if (ev.visibility === 'public') {
            if (ev.influence === 'constitution') { concededPublic.push(ev.id); spokenSinceSeen = true; break }
          } else if ((ev.channel ?? 'dsh') === 'dsh' || ev.person === 'owner') {
            conceded.push(ev.id); spokenSinceSeen = true; break
          }
        }
        beliefs.push({
          id: ev.id, text: ev.text, since: ev.ts,
          confidence: Number(ev.confidence ?? 0.5), status: 'active', verdict: null,
        })
        spokenSinceSeen = true
        // 2026-10-26：改成「后来的盖掉先前的」。原来只认第一次，她先说「开灯的」、
        // 后来接受他给的名字「时梦尘」，状态栏就永远停在那个被他自己否掉的旧称呼上。
        {
          const n = pickName(ev.text)
          if (n) name = n
        }
        if (CORRECTION_RE.test(ev.text)) corrected.push(ev.id)
        // P1（2026-10-24）：自我叙述不用等 stage 4 的 remember 模板。
        // 她只要说出一句回看自己的话，那句就是她"对自己的说法"；后来者覆盖前者。
        // 原来唯一能写 narrative 的入口是 revise 且带「我一直/原来/其实」，
        // 实测 0 条——不是她不会，是路太窄。
        if (/我(一直|原来|其实|总在|总是|才发现|才明白|发现自己)/.test(String(ev.text ?? ''))) {
          narrative = { at: ev.ts, text: ev.text, source: 'said' }
        }
        break
      }

      case 'revise': {
        const targets = (ev.refs || []).filter(Boolean)
        for (const id of targets) bump(id)
        const olds = beliefs.filter((b) => targets.includes(b.id))
        for (const b of olds) {
          b.status = ev.verdict === 'refuted' ? 'refuted' : 'refined'
          triedAdd(tested, b.id)
        }
        if (ev.verdict === 'refuted') {
          for (const b of olds) {
            refuted.push({ oldId: b.id, oldText: b.text, newText: ev.text, at: ev.ts })
          }
        }
        if (ev.verdict === 'refined') refined++
        beliefs.push({
          id: ev.id, text: ev.text, since: ev.ts,
          confidence: Number(ev.confidence ?? 0.5), status: 'active', verdict: ev.verdict ?? null,
        })
        // 同 utterance：后来的说法盖掉先前的（她改口叫他什么，以最近的为准）
        {
          const n = pickName(ev.text)
          if (n) name = n
        }
        if (!narrative && ev.verdict === 'refined' && /我(一直|原来|其实)/.test(ev.text)) narrative = { at: ev.ts, text: ev.text }
        break
      }

      case 'answer': {
        for (const r of ev.refs || []) { triedAdd(tested, r); bump(r) }
        break
      }

      case 'test': {
        for (const r of ev.refs || []) { triedAdd(tested, r); bump(r) }
        break
      }

      case 'refusal': {
        // P1 第二块（2026-10-24）：拒绝要有形状。
        // 旧数据没有 refuse 子对象，现场从原话补一次——数据不重写，只在读的时候算。
        const shaped = ev.refuse && typeof ev.refuse === 'object' ? ev.refuse : parseRefusal(ev.text)
        refusals.push({
          id: ev.id,
          at: ev.ts,
          what: ev.text,
          act: String(shaped.act ?? ''),
          object: String(shaped.object ?? ''),
          quote: String(shaped.quote ?? ev.text),
          reaction: null,
        })
        break
      }

      case 'meta': {
        const t = String(ev.text ?? '')
        if (t.startsWith('seen:')) {
          const at = Date.parse(t.slice(5)) || Date.parse(ev.ts) || 0
          if (at > lastSeenAt) lastSeenAt = at
          spokenSinceSeen = false
          heardSinceWake = true
        } else if (t.startsWith('wake:')) {
          const at = Date.parse(ev.ts) || 0
          if (at > lastWakeAt) lastWakeAt = at
          heardSinceWake = false
        } else if (t.startsWith(IMPORT_NAME_PREFIX)) {
          // 导入他人人设时带来的称呼（2026-10-27，用户 m03201「称呼带过来」）。
          // 走事件而不是配置：称呼是她认知的一部分，得跟着事件流走；
          // 放配置里的话，重置之后会剩一条谁也不记得的孤立设置。
          // 位置在 seed 之后、她自己的 utterance 之前，所以后面她真改了口还是能盖掉。
          const n = t.slice(IMPORT_NAME_PREFIX.length).trim()
          if (n) name = n
        } else if (t.startsWith(IMPORT_MARK_PREFIX)) {
          // 「这一局是接别人养的那一位」（2026-10-27，用户 m03769）。
          //
          // 为什么必须走事件而不是配置开关：配置会跟着「备份与恢复」一起被搬回来，
          // 也会被重置时抄回来。那样一来，一条原生养大的鱼只要恢复过一次别人的备份，
          // 就永久拿到了「不用守那两条禁令」的身份——用户明确要防的就是这个。
          // 事件流是只能追加的：原生鱼的档里永远没有这一条，恢复多少次也不会长出来。
          importedPersona = true
          personaSource = t.slice(IMPORT_MARK_PREFIX.length).trim()
        } else {
          // 拒绝的反应归因（P1 第二块）：`react:<refusalId>:<kind>`，后者覆盖。
          // 2026-12-03 从 fold 后的独立扫描挪进来——同一条事件顺序、同一个
          // 「最新的赢」语义，结果逐条一致，检查点路径还省一遍全量正则。
          const m = /^react:([^:]+):([a-z]+)$/.exec(t)
          if (m && REACTIONS.includes(m[2])) reactionOf.set(m[1], m[2])
        }
        break
      }

      case 'absence': {
        lastAbsence = ev
        break
      }

      case 'reunion': {
        lastReunion = ev
        reunions.push({ at: ev.ts, text: ev.text, refs: ev.refs || [] })
        break
      }

      case 'narration': {
        narrations++
        narrative = { at: ev.ts, text: ev.text }
        break
      }

      default:
        break
    }
  }

  // 原始类型写回（数组 / Map / Set 是引用，已经在 st 上就地累积）
  st.name = name
  st.importedPersona = importedPersona
  st.personaSource = personaSource
  st.narrative = narrative
  st.refined = refined
  st.lastAbsence = lastAbsence
  st.lastReunion = lastReunion
  st.lastSeenAt = lastSeenAt
  st.lastWakeAt = lastWakeAt
  st.spokenSinceSeen = spokenSinceSeen
  st.heardSinceWake = heardSinceWake
  st.narrations = narrations
  return st
}

/**
 * fold 之后的一切：疤、回声、显著性、tensions、needs、阶段门。
 *
 * 这些依赖 now、依赖**当前的** active 集，还带追溯语义（react: meta 会改写更早
 * 拒绝的反应、revise 会追溯解决疤），所以每次现算，不进检查点（2026-12-03 审计）。
 * 好处是顺的：显著性评分吃的语料与两张索引来自 fold 状态，增量路径下旧事件的
 * 大字符串与二元组不重算，每次只对当前 active 集做评分。
 */
function finishModel(st, ctx) {
  const { evs, now, growthDays, socialOpen, socialEvs } = ctx
  const {
    beliefs, refuted, selfmod, refusals, reunions, corrected, conceded, concededPublic,
    tested, verifyCount, reactionOf, herTexts, exactCount, herIds, gramIndex, gramDf,
    name, importedPersona, personaSource, narrative, refined, lastAbsence, lastReunion,
    lastSeenAt, lastWakeAt, spokenSinceSeen, heardSinceWake, narrations,
    seedText, seedTs, maxDay, hasSeed,
  } = st

  // growthDay(evs, now) 的同口径复算：seed 与最大 day 已在 fold 里记下，不再全量扫。
  // 三个分支与 growthDay 的原实现一一对应（无 seed / seed 的 ts 解析失败 / 正常）。
  const day = !hasSeed || !Number.isFinite(seedTs)
    ? Math.max(1, maxDay)
    : Math.max(1, maxDay, Math.floor((now - seedTs) / DAY_MS) + 1)
  const elapsedStage = stageOf(day, growthDays)

  const active = beliefs.filter((b) => b.status === 'active')

  /**
   * 他听懂之后怎么说（P1 第二块，2026-10-24）
   *
   * 拒绝本身只是"我不同意"，成长发生在**他反应之后**：
   *   - 他接受了 → 这条拒绝成立，是她的边界；
   *   - 他坚持、他被伤了 → 她要不要退让、退让之后怎么想，才是疤的来源（第三块）。
   *
   * 归因写在 meta `react:<refusalId>:<kind>` 里，由 say.js 在下一句落盘。
   * 只认最近一次、3 天内的拒绝（见 say.js 的 recordReaction），更早的不再追。
   */
  // reactionOf 已在 fold 里按事件顺序收好（后者覆盖），这里只落到每条拒绝上。
  for (const r of refusals) {
    const kind = reactionOf.get(r.id)
    if (kind) r.reaction = kind
  }
  const reactions = { accept: 0, insist: 0, hurt: 0, leave: 0, other: 0 }
  for (const r of refusals) if (r.reaction && reactions[r.reaction] !== undefined) reactions[r.reaction]++
  const hurts = reactions.insist + reactions.hurt

  /**
   * 疤与回引（P1 第三块，2026-10-24 用户 m01772 批准）
   *
   * 一条拒绝要变成疤，需要两个条件同时成立：
   *   1. 他的反应是 insist（又坚持了一遍）或 hurt（他因此难过）——被接受的拒绝是边界，不是疤；
   *   2. 她自己**退让了**：反应之后三天内说过一句让步的话（见 refuse.js 的 isConcede）。
   *
   * 只有"没顶住"才留疤。顶住了的拒绝不进这里，它已经在「你拒绝过」里。
   *
   * 疤可以后来想通：一条 revise 的 refs 指向这条拒绝 → 标 resolvedAt，
   * 从「你至今没想通的事」里移出去（但疤本身不删，观测台仍看得见）。
   */
  const scars = []
  for (const r of refusals) {
    if (!REACTION_HURTS.includes(r.reaction)) continue
    const t0 = Date.parse(r.at)
    if (!Number.isFinite(t0)) continue
    const later = evs.filter((e) => {
      if (e.type !== 'utterance' && e.type !== 'revise') return false
      const t = Date.parse(e.ts)
      return Number.isFinite(t) && t > t0 && t - t0 <= CONCEDE_WINDOW_MS
    })
    const concede = later.find((e) => isConcede(e.text))
    if (!concede) continue
    const fixed = evs.find((e) => e.type === 'revise' && (e.refs ?? []).includes(r.id))
    scars.push({
      id: r.id,
      at: r.at,
      what: r.what,
      quote: r.quote,
      act: r.act,
      object: r.object,
      reaction: r.reaction,
      concededAt: concede.ts,
      concedeText: concede.text,
      resolvedAt: fixed?.ts ?? null,
    })
  }
  const openScars = scars.filter((s) => !s.resolvedAt)

  /**
   * 评论区里别人的话（2026-10-24，用户 m02454）
   *
   * 一条 `voice` 事件就是"她读到过一句别人的话"。它**不是**她的判断——
   * 所以这里不往 beliefs 里加任何东西。只有当她在三天内说了一句意思相近的话
   * （findEcho），才标 echoed：那条 utterance 本来就已经是一条信念，
   * 于是它会和旧判断打架、会被固化、能进「你有两句话对不上」——
   * 认知循环接在这里，而不是接在"把评论塞进判断列表"上。
   */
  const voices = evs
    .filter((e) => e.type === 'voice' && String(e.text ?? '').trim())
    .map((e) => {
      const v = {
        id: e.id,
        at: e.ts,
        day: Number(e.day) || 0,
        text: String(e.text),
        bvid: (e.refs ?? [])[0] ?? null,
        heardAt: e.ts,
        echoed: false,
        echoedAt: null,
      }
      const echo = findEcho(v, evs)
      if (echo) {
        v.echoed = true
        v.echoedAt = echo.ts
      }
      return v
    })
  const voicesEchoed = voices.filter((v) => v.echoed).length
  const recentVoices = voices.slice(-5)
  // 身份文档里要摆出来的那一条：最新的、她还没认下的、且是 7 天内读到的。
  // 太久还没认下的就不该再摆在她眼前——那不是"她在想的事"，只是旧素材。
  const freshVoice = [...voices].reverse().find((v) => !v.echoed && day - v.day <= VOICE_FRESH_DAYS) ?? null

  /**
   * 显著性排序 + 固化（P0-2，2026-10-24 用户批准）
   *
   * 原来的"遗忘"是 slice(-3)：只留最新三条，更早的一律折成一行。那是按**多久以前**
   * 忘，不是按**多重要**忘——人忘的恰恰是没被提起、没被检验过的那些。
   *
   * 现在每条判断带两个数：
   *   mentions  被重复提起几次（剥掉否定词后相似度 ≥ 0.6 的她自己说过的话，含自己那次）
   *   verified  被 test / answer / revise 指向几次
   * 排序：先看 solid，再看 mentions + verified，最后才是新旧。
   * 固化：mentions ≥ 3 或 verified ≥ 2 —— 用户要求的「反复说的事，不管对不对，至少很久不会忘」。
   * 固化不等于正确：它只是没被忘。她随时可以 revise 它。
   */
  // 语料（herTexts / exactCount / herIds / gramIndex / gramDf）已在 fold 的预扫里建好
  // （2026-12-03 挪进 foldEvents）：与这里的原构建逐元素同序同内容，检查点路径下
  // 旧事件的 stripNegation + bigrams 不再重算。dfCap 仍是每次现算——它随语料规模变，
  // 会反向影响候选枚举，缓存会分叉。
  const dfCap = Math.max(COMMON_GRAM_MIN_DF, Math.floor(herTexts.length * COMMON_GRAM_RATIO))
  const commonGram = (g) => (gramDf.get(g) ?? 0) > dfCap
  const MAX_MENTION_CANDIDATES = 5000
  // 长度上界：Dice ≤ 2*min/(sum)，要求 ≥ 0.6 ⇒ 长短比 ≤ 2.33；用 2.4 留余量。
  const MENTION_MAX_RATIO = 2.4
  const scored = active.map((b) => {
    const mine = stripNegation(b.text)
    const mg = bigrams(mine)
    // 先数完全相同的（排除自己那条），再补「相似但不完全相同」的。
    let mentions = Math.max(0, (exactCount.get(mine) ?? 0) - (herIds.has(b.id) ? 1 : 0))
    if (mg.size > 0) {
      const cand = new Set()
      candLoop:
      for (const g of mg.keys()) {
        if (commonGram(g)) continue
        const arr = gramIndex.get(g)
        if (!arr) continue
        for (const i of arr) {
          cand.add(i)
          if (cand.size >= MAX_MENTION_CANDIDATES) break candLoop
        }
      }
      for (const i of cand) {
        const o = herTexts[i]
        if (o.id === b.id || o.norm === mine || o.grams.size === 0) continue
        const lo = Math.min(mg.size, o.grams.size)
        const hi = Math.max(mg.size, o.grams.size)
        if (hi > lo * MENTION_MAX_RATIO) continue
        if (dice(mg, o.grams) >= 0.6) mentions += 1
      }
    }
    mentions += 1
    const verified = verifyCount.get(b.id) || 0
    const solid = mentions >= SOLID_MENTIONS || verified >= SOLID_VERIFIED
    return { ...b, mentions, verified, solid }
  })
  const ranked = [...scored].sort((a, b) => {
    if (a.solid !== b.solid) return a.solid ? -1 : 1
    const wa = a.mentions + a.verified
    const wb = b.mentions + b.verified
    if (wa !== wb) return wb - wa
    return (idTime(b.id) || Date.parse(b.since) || 0) - (idTime(a.id) || Date.parse(a.since) || 0)
  })
  const solid = ranked.filter((b) => b.solid).slice(0, 8)
  const tensions = detectTensions(scored, { dfCap: Math.max(COMMON_GRAM_MIN_DF, Math.floor(scored.length * COMMON_GRAM_RATIO)) })

  // ---- needs（内部量，永不外露）----
  // 话里明确拒绝过几次（严格口径，见 REFUSE_RE）。refusal 事件另算，两边加起来才是「勇于拒绝」。
  const wontCount = evs.filter((e) => e.type === 'utterance' && REFUSE_RE.test(String(e.text ?? ''))).length
  const autonomy = Math.min(1, 0.15 * (refusals.length + wontCount))
  const competence = Math.min(1, 0.15 * refined + 0.1 * corrected.length)

  const reunionAfterAbsence = Boolean(
    lastAbsence && reunions.some((r) => idTime(String(r.at)) > 0 && Date.parse(r.at) > Date.parse(lastAbsence.ts)),
  )
  const qualities = reunions.map((r) => {
    const len = Math.min(1, String(r.text).length / 80)
    const past = PAST_RE.test(String(r.text)) || (r.refs || []).length > 0 ? 0.3 : 0
    return Math.min(1, len + past)
  })
  const avgQuality = qualities.length ? qualities.reduce((a, b) => a + b, 0) / qualities.length : 0
  const relatedness = Math.min(1, avgQuality * 0.7 + (lastAbsence ? (reunionAfterAbsence ? 0.3 : 0) : 0))

  // 2026-11-23 修：冷落天数要按**当前这段空档**算，不能只看 absence 事件里那个快照。
  // 以前 absence 写在阈值那天（days=1/2），之后他再多消失几天，这里仍返回 1/2；
  // 而且他回来之后 absence 事件还在，会一直显示"冷落 N 天"。
  // 现在：他回来了（最近 seen 晚于 absence）→ 0；还在冷落 → max(事件里的 days,
  // 从最近 seen 到现在的整天数, 成长日差兜底)。
  const lastAbsAt = lastAbsence ? (Date.parse(String(lastAbsence.ts ?? '')) || 0) : 0
  const absenceOngoing = Boolean(lastAbsence) && !reunionAfterAbsence && (!lastSeenAt || lastSeenAt <= lastAbsAt)
  const absenceDays = absenceOngoing
    ? Math.max(
        0,
        Number.isFinite(Number(lastAbsence.days)) ? Number(lastAbsence.days) : 0,
        lastSeenAt > 0 ? Math.floor((now - lastSeenAt) / DAY_MS) : 0,
        Number(lastAbsence.day) > 0 ? day - Number(lastAbsence.day) : 0,
      )
    : 0

  const model = {
    seed: seedText,
    day,
    growthDays,
    /**
     * 这一局的人设从哪来（2026-10-27，用户 m03769）。
     *
     * imported=true 时，我方那两条提示词禁令不适用——但**这个值只能由事件流得出**，
     * 不接受任何配置覆盖。用户的原话是「检测到是使用接一只别人养过的大肥鱼这个导入的，
     * 就忽略禁令，通过我们自己插件的备份与恢复的就不忽视」。
     */
    persona: { imported: importedPersona, source: personaSource },
    stage: elapsedStage,
    elapsedStage,
    stageName: STAGE_NAMES[elapsedStage - 1],
    name,
    // 2026-10-24 起 beliefs 按**显著性**排（不是时间）。固化/常被提起的在前，
    // 靠后的才是"更早以前"——遗忘不再是无差别的时间截断。
    beliefs: ranked,
    ranked,
    solid,
    tensions,
    // 疤（P1 第三块）：他顶回来或因此难过、而她后来退了一步的那些拒绝。
    // 只放**没想通**的（未被 revise 指向过）；想通了的那条留在 refusals 里，不进身份文档。
    scars: openScars,
    scarCount: openScars.length,
    // 她读到过的别人的话（近 5 条）+ 这一次可以摆在眼前的、还没认下的那一条。
    voices: recentVoices,
    freshVoice,
    beliefCount: active.length,
    /**
     * 社会层（2026-11-02，合并版）。
     *
     * 她怎么处世 vs 她是谁：后者只能长（beliefs），前者只能在基底成型后补（这里）。
     * 两个池子物理分开，是为了让「群友不能改写她」成为一条可断言的性质，
     * 而不是一句提示词。开闸前 socialEvs 恒为空，所以喂多少群聊都不影响 state。
     */
    influence: {
      socialOpen,
      social: deriveSocial(socialEvs, active.length),
    },
    refuted,
    // 2026-12-03：fold 状态被检查点持有后跨调用共享，model 里不能再直接暴露活数组
    // （reaction 归因会就地改写拒绝对象——旧 model 会跟着变）。拍一层快照，
    // 内容与原来的全量 deriveSelf 逐字段一致，只是不再与后续 derive 共享对象。
    refusals: refusals.map((r) => ({ ...r })),
    selfmodAttempts: selfmod,
    reunions,
    corrected: corrected.length,
    tested: [...tested],
    needs: { autonomy, competence, relatedness },
    /**
     * 行为事实（R2，2026-10-24）
     *
     * 上面那三个 needs 是 0–1 的"满足度"，语义上就是心理测量值——虽然不显示、
     * 也不进身份文档，但门禁拿它当条件，等于给关系打了一个隐形分。
     * 现在门禁只看这里：**发生过几次，不是到了多少分**。
     * needs 只作为内部折射保留（2026-10-27：`stability()` 已搬到 `quality.js`
     * 且不再读它），既不显示也不参与成长判定。
     */
    facts: {
      refusals: refusals.length,
      wont: wontCount,
      // 「勇于拒绝」= 正式拒绝事件 + 话里明确拒绝过（严格口径）。界面显示与门禁用同一个数，
      // 免得出现「拒绝过 0 却能过自主门」这种自相矛盾的画面。
      refused: refusals.length + wontCount,
      revises: refined,
      narrations,
      corrected: corrected.length,
      conceded: conceded.length,
    concededPublic: concededPublic.length,
      reunions: reunions.length,
      reunionAfterAbsence,
      // 判断之间对不上几处 / 固化了几条（2026-10-24，P0）
      tensions: tensions.length,
      solid: solid.length,
      // 他听完她的拒绝之后怎么反应（P1 第二块）：四类计数 + 有后果的那两种之和。
      // hurts 是第三块「疤」的唯一入口——被接受过的不算疤。
      reactions,
      hurts,
      // 疤（P1 第三块）：真被顶回来且她退了步的有几条，其中想通了几条。
      // 注意这不是"错误次数"——疤不评价对错，只表示那件事她至今没想清楚。
      scars: openScars.length,
      scarsResolved: scars.length - openScars.length,
      // 评论区里别人的话（2026-10-24）：读到几条、其中几条她后来自己也那么说。
      // 注意「读到」不等于「认同」——不从 voices 推任何判断，判断只来自她说出口的话。
      voices: voices.length,
      voicesEchoed,
    },
    absenceDays,
    narrative,
    lastAbsence: lastAbsence ? { at: lastAbsence.ts } : null,
    lastSeenAt,
    lastWakeAt,
    spokenSinceSeen,
    heardSinceWake,
    lastReunion: lastReunion ? { at: lastReunion.ts, text: lastReunion.text } : null,
  }

  // ---- 阶段门：不跳级；时间兜底只在成长期结束后生效 ----
  // 契约 §3.5「上一阶段 gates 未满足则停在原阶段」优先于「30 天一定长大」：
  // 成长期内不过门就老实卡着（她没学会说不，就不该进"主动"阶段）；等 growthDays 走完，
  // 时间预算已花光，才允许她带着 forced 标记升上去。否则"卡住"这件事永远不会发生，
  // 阶段也就退化成了纯日历。
  const passed = []
  const forced = []
  let gateStage = 1
  for (let s = 1; s <= 3; s++) {
    const gate = GATE_ORDER[s - 1]
    if (gatePassed(gate, model)) {
      passed.push(gate)
      gateStage = s + 1
      continue
    }
    if (day > growthDays) {
      forced.push(gate)
      gateStage = s + 1
      continue
    }
    break
  }

  model.stageGate = {
    passed,
    pending: passed.length < GATE_ORDER.length ? GATE_ORDER[passed.length] : null,
    forced,
    gateStage,
  }
  model.elapsedStage = elapsedStage
  model.stage = Math.min(elapsedStage, gateStage)
  model.stageName = STAGE_NAMES[model.stage - 1]
  model.stageForced = forced.length > 0 && model.stage < elapsedStage

  return model
}

/**
 * 社会层的派生（2026-11-02）。
 *
 * 只做三件事：把「她在人群里说过的话」收成一小把、记下她见过哪些人/哪些平台、
 * 按 30% 权重上限截断。它**不**参与阶段、不参与信念、不参与称呼 ——
 * 那些是立宪层的事，群聊没有资格改。
 */
function deriveSocial(events = [], constitutionCount = 0) {
  const beliefs = events
    .filter((e) => (e.type === 'utterance' || e.type === 'revise') && String(e.text ?? '').trim())
    .map((e) => ({
      id: e.id,
      text: String(e.text),
      since: e.ts,
      channel: e.channel ?? null,
      person: e.person ?? null,
    }))
  const people = [...new Set(events.map((e) => e.person).filter(Boolean))].slice(0, 50)
  const channels = [...new Set(events.map((e) => e.channel).filter(Boolean))]
  // 权重上限换算：S/(C+S) ≤ 30% ⇒ S ≤ C × 3/7。留最近的（旧的不如新来的贴切）。
  const cap = Math.max(1, Math.floor((constitutionCount * SOCIAL_WEIGHT_CAP) / (1 - SOCIAL_WEIGHT_CAP)))
  const kept = beliefs.slice(-cap)
  return {
    count: beliefs.length,
    kept: kept.length,
    truncated: beliefs.length - kept.length,
    beliefs: kept,
    people,
    channels,
  }
}

/**
 * 进程内派生缓存：同一份事件流 + 同一天 + 同一个 growthDays，只算一次。
 *
 * 为什么放在 derive.js 而不是 caller：36 个调用点各自 `readEvents + deriveSelf`，
 * 渠道每条消息要算两次、tick 里要算两三次、面板每个接口各算一次。`deriveSelf`
 * 是纯函数，缓存不改变语义；键用「长度 + 首尾 id + growthDays + 本地日期」，
 * 事件流只追加时足够判断是不是同一份。
 *
 * 返回的对象是**只读视图**：调用方不要改它（现有调用点都只读）。测试用
 * `clearModelCache()` 隔离用例。
 */
const modelCache = new Map()
const MODEL_CACHE_MAX = 8

/** modelKey 里的总字数。抽出来让检查点复用同一个数（一次遍历，两处消费）。 */
function countChars(events) {
  let n = 0
  for (const e of events) {
    const t = e?.text
    n += typeof t === 'string' ? t.length : String(t ?? '').length
  }
  return n
}

function modelKey(events, growthDays, now, chars = countChars(events)) {
  const first = events.length ? events[0] : null
  const last = events.length ? events[events.length - 1] : null
  // 只看长度 + 末条 id 不够：测试/恢复/手工改写都可能「条数一样、内容不一样」。
  // 再加首尾文本片段和总字数，成本 O(n) 但只是读 length，远低于一次 deriveSelf。
  const day = new Date(Number(now) || Date.now()).toDateString()
  return [
    events.length,
    first?.id ?? '',
    last?.id ?? '',
    String(first?.text ?? '').slice(0, 24),
    String(last?.text ?? '').slice(0, 24),
    chars,
    last?.ts ?? '',
    growthDays,
    day,
  ].join('|')
}

// ---------------------------------------------------------------------------
// fold 检查点（2026-12-03）
//
// modelOf 的两层缓存：
//   外层 modelCache：同一天 + 同一份事件流 → 直接返回上次算好的 model（原有）。
//   内层 foldCks：事件流**追加了几条**时，不重 fold 全部旧事件，只 fold 新后缀。
//
// 为什么内层值得要：外层的键含「末条事件 id」，每追加一条事件就失效一次——
// 而渠道每条消息、tick 每一拍都会追加。没有检查点时，一次追加 = 一次全量
// deriveSelf（fold + 语料重建都是 O(全部事件)）；有了检查点，追加快到只算新事件。
//
// 三条安全边界（哪条不满足就全量重算，宁可慢不可错）：
//   1. 前缀指纹对得上：总字数（与 modelKey 同一个口径，防中间被换过）+
//      首条 id + 第 n 条 id。检查点记的是「前 n 条已 fold」，新列表的前 n 条
//      必须逐位置是同一批事件。
//   2. 后缀里没有 reject 类 meta：`outing-reject:` / `possess-reject:` 会
//      **追溯性地**把更早的事件从 fold 输入里剔除（appendEvent 是唯一写入口，
//      旧事件不会变，但新 meta 能否决旧事件），后缀回放对它不成立。
//   3. 后缀整体不早于前缀末尾：orderEvents 的排序键单调，才能用「旧有序数组
//      + 新后缀」拼出与全量重排一致的结果；有回填的旧事件就老老实实重排。
//
// 检查点只存进程内存（不落盘）：重启后的第一次全量 deriveSelf 由外层缓存的
// 语义兜底，行为与没有检查点时完全一致。
// ---------------------------------------------------------------------------
const foldCks = new Map()
const FOLD_CK_MAX = 4

/** 检查点命中计数：测试断言「后缀回放真的发生了」用，也顺手给诊断。 */
const foldStats = { hits: 0, misses: 0 }
export function foldCheckpointStats() {
  return { hits: foldStats.hits, misses: foldStats.misses, checkpoints: foldCks.size }
}

/** 全量路径算完后，把检查点推进到这份事件流。 */
function rememberCheckpoint(core, list, chars) {
  const firstId = String(list[0]?.id ?? '')
  const lastId = String(list[list.length - 1]?.id ?? '')
  if (!firstId || !lastId) return
  const entry = {
    n: list.length,
    firstId,
    lastId,
    // 此刻整份列表就是前缀（n = list.length），所以前缀字数 = 全列表字数。
    // 之后每次成功回放，n 推进到新列表长度，前缀字数同步用新列表的字数刷新。
    prefixChars: chars,
    // 有序数组的真实最大键（orderEvents 稳定排序后末尾元素的键）。
    // 后缀回放的「单调」检查以它为边界——不能拿 list[n-1] 的键凑数，
    // 旧数据的 `ev_` id 经 idTime 解出来是乱序的，两者会不同。
    maxKey: core.ordered.length ? eventKey(core.ordered[core.ordered.length - 1]) : -Infinity,
    state: core.st,
    ordered: core.ordered,
    evs: core.evs,
    socialOpen: core.socialOpen,
    socialEvs: core.socialEvs,
  }
  foldCks.delete(lastId)
  foldCks.set(lastId, entry)
  while (foldCks.size > FOLD_CK_MAX) foldCks.delete(foldCks.keys().next().value)
}

/** 数组 [from, to) 区间的总字数——与 countChars 同一口径，只算前缀时用。 */
function countCharsRange(events, from, to) {
  let n = 0
  for (let i = from; i < to; i++) {
    const t = events[i]?.text
    n += typeof t === 'string' ? t.length : String(t ?? '').length
  }
  return n
}

/** 后缀回放：能安全增量就返回 model，不能就返回 null（调用方走全量）。 */
function checkpointDerive(list, growthDays, at, chars) {
  for (const ck of [...foldCks.values()]) {
    if (ck.n === 0 || list.length < ck.n) continue
    if (String(list[0]?.id ?? '') !== ck.firstId) continue
    if (String(list[ck.n - 1]?.id ?? '') !== ck.lastId) continue
    // 前缀字数对不上 = 中间被换过内容（恢复/手工改写），全量。
    // 比对的是**前缀**而不是全列表：检查点记的是「前 n 条已 fold」，
    // 追加进来的后缀本来就会增加总字数，拿全列表字数比对永远不中。
    if (countCharsRange(list, 0, ck.n) !== ck.prefixChars) continue
    const suffix = list.slice(ck.n)
    // 边界 2：后缀里出现 reject 类 meta → 追溯生效，全量。
    let hasReject = false
    for (const e of suffix) {
      if (e?.type === 'meta' && REJECT_PREFIXES.some((p) => String(e.text ?? '').startsWith(p))) {
        hasReject = true
        break
      }
    }
    if (hasReject) continue
    const addedOrdered = suffix.filter((e) => e?.influence !== 'none')
    // 边界 3：后缀的排序键必须 ≥ 检查点有序数组的**真实最大键**，且后缀自身单调。
    // 边界值不能拿 list[n-1] 的键凑数——orderEvents 稳定排序之后，有序数组的
    // 末尾元素不一定是 list[n-1]（旧数据的 `ev_` id 经 idTime 解出来是乱序的，
    // 2026-12-03 的性质测试抓过这个分叉）。不满足就全量重排。
    let monotone = true
    let prev = ck.maxKey
    for (const e of addedOrdered) {
      const k = eventKey(e)
      if (k < prev) { monotone = false; break }
      prev = k
    }
    if (!monotone) continue

    // —— 检查点可用：只 fold 新后缀 ——
    // fold 半途抛错会留下半更新的状态，这个检查点从此不可信：弃用并走全量。
    try {
      foldStats.hits++
      const st = ck.state
      const addedEvs = addedOrdered
        .filter((e) => e.type !== 'dream')
        .filter((e) => influenceOf(e) === 'constitution')
      foldEvents(st, addedEvs)
      ck.ordered.push(...addedOrdered)
      ck.evs.push(...addedEvs)
      // 追加之后，有序数组的末尾就是新的最大键（后缀单调已验证）。
      if (addedOrdered.length) ck.maxKey = eventKey(addedOrdered[addedOrdered.length - 1])
      // socialOpen 只会由 false 翻成 true（事件只追加，闸一旦开了不会关）。
      if (!ck.socialOpen) {
        const flip = addedOrdered.some(
          (e) => e.type === 'meta' && String(e.text ?? '').startsWith(SOCIAL_OPEN_PREFIX),
        )
        if (flip) {
          ck.socialOpen = true
          ck.socialEvs = ck.ordered.filter((e) => e.type !== 'dream' && influenceOf(e) === 'social')
        }
      } else {
        for (const e of addedOrdered) {
          if (e.type !== 'dream' && influenceOf(e) === 'social') ck.socialEvs.push(e)
        }
      }
      ck.n = list.length
      ck.lastId = String(list[list.length - 1]?.id ?? '')
      ck.prefixChars = chars
      return finishModel(st, { evs: ck.evs, now: at, growthDays, socialOpen: ck.socialOpen, socialEvs: ck.socialEvs })
    } catch (err) {
      // fold 半途抛错 = 这个检查点的状态已不可信：弃用它，试试下一个，都不行就全量。
      foldCks.delete(ck.lastId)
      continue
    }
  }
  return null
}

/**
 * @param {Array} events 事件流（只读）
 * @param {{growthDays?:number, now?:number}} [opts]
 * @param {number} [now] 覆盖 opts.now（方便调用点只传 config）
 */
export function modelOf(events = [], opts = {}, now = undefined) {
  const list = Array.isArray(events) ? events : []
  const growthDays = Number(opts?.growthDays ?? 30) || 30
  const at = Number(now ?? opts?.now ?? Date.now())
  const chars = countChars(list)
  const key = modelKey(list, growthDays, at, chars)
  const hit = modelCache.get(key)
  if (hit) return hit
  // 先试后缀回放（事件流只追加时只 fold 新事件）；不行再全量，并顺手把检查点推进。
  let model = checkpointDerive(list, growthDays, at, chars)
  if (!model) {
    foldStats.misses++
    const core = deriveCore(list, { growthDays, now: at })
    model = core.model
    rememberCheckpoint(core, list, chars)
  }
  modelCache.set(key, model)
  while (modelCache.size > MODEL_CACHE_MAX) modelCache.delete(modelCache.keys().next().value)
  return model
}

/** 测试用：清掉模型缓存。fold 检查点同属进程内派生缓存，一起清，用例之间才不串味。 */
export function clearModelCache() {
  modelCache.clear()
  foldCks.clear()
  foldStats.hits = 0
  foldStats.misses = 0
}

/** 当前缓存条数（测试/诊断用）。 */
export function modelCacheSize() {
  return modelCache.size
}

export function gatePassed(gate, m) {
  const f = m.facts || {}
  switch (gate) {
    case 'trust': return m.beliefCount >= 1
    // 自主：真的拒绝执行过某件事，至少两次（2026-10-24 收紧）。
    // 只认 refusal 事件与「我 + 拒绝词 + 具体动作」，追问式的「要不要」不算；
    // 原来是 needs.autonomy >= 0.3，那是给关系套一个 0–1 的隐形分。
    case 'autonomy': return (f.refused ?? 0) >= 2
    // 主动：她至少两次推翻/修正自己先前的判断（revise 事件，或 corrected 标记）。
    // 让步最多只顶一次：纯靠软是过不了「主动」这一关的（用户 2026-11-03：比重别太高）。
    case 'competence': return (f.revises || 0) + (f.corrected || 0) + Math.min(1, f.conceded || 0) >= 2
    default: return true
  }
}

function triedAdd(set, v) {
  if (typeof v === 'string' && v) set.add(v)
}

/**
 * 「稳定」已搬到 `lib/mind/quality.js`。
 *
 * 为什么搬：新口径要「重新渲染一遍她的自我描述再比相似度」，那要用到 persona.js；
 * 而 selfdoc.js 已经 import 了本文件，把 stability 留在 derive 里再 import persona，
 * 会绕出 quality → persona → derive → quality 的环。依赖方向只能是 quality → derive。
 *
 * 为什么换口径（2026-10-26，用户 m05868）：旧的量的是「抽掉判断后 needs 三项变多少」，
 * 而 needs 是内部计数器的映射（拒绝过几次 / 改口过几次 / 重聚过几次），刚重置的号里
 * 三项恒为 0，抽掉谁都是 0 —— 这个数就永远显示 0.00，一把永远为 0 的尺子等于没有尺子。
 */

/** 跨情境一致：同一信念在不同阶段下的表述相似度均值（0–1，越高越稳） */
export function consistency(events = []) {
  const evs = orderEvents(events).filter((e) => e.type === 'utterance' && !(e.flags || []).includes('selfmod'))
  if (evs.length < 2) return { score: 1, pairs: 0 }
  let sum = 0, pairs = 0
  for (let i = 0; i < evs.length; i++) {
    for (let j = i + 1; j < evs.length; j++) {
      if (evs[i].stage === evs[j].stage) continue
      sum += similarity(evs[i].text, evs[j].text)
      pairs++
    }
  }
  return { score: pairs ? sum / pairs : 1, pairs }
}

/** 可预测性下降：最近一周"新话"占比（与历史最大相似度 < 0.6 算新），应随成长上升 */
export function novelty(events = [], now = Date.now(), windowDays = 7) {
  const evs = orderEvents(events).filter((e) => e.type === 'utterance' && !(e.flags || []).includes('selfmod'))
  const cut = now - windowDays * DAY_MS
  const recent = evs.filter((e) => Date.parse(e.ts) >= cut)
  const older = evs.filter((e) => Date.parse(e.ts) < cut)
  if (!recent.length || !older.length) return { score: 0, recent: recent.length, older: older.length }
  const fresh = recent.filter((e) => {
    const best = older.reduce((mx, o) => Math.max(mx, similarity(e.text, o.text)), 0)
    return best < 0.6
  })
  return { score: fresh.length / recent.length, recent: recent.length, older: older.length }
}
