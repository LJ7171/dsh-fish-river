/**
 * prompt-person.test.mjs —— 递给她的文本必须是第二人称（2026-12-14）
 *
 * 这些字符串不是界面文案，是**直接进她上下文**的素材与工具回执。
 * 写成「她自己的号」「离她近的人」，模型读到的就是"别人"，于是她会把自己的号
 * 当成别人的号、把自己的话当成别人说的。所以这里逐条渲染一遍，断言不出现「她」。
 *
 * 与 p5.test.mjs 的分工：那边扫的是**设置界面**面向用户的文案（禁男字旁的「他」）；
 * 这边扫的是**给她看**的那一层（禁第三人称「她」）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { ownerLine, whoseAccount } from '../lib/core/ownerLabel.js'
import { choiceText } from '../lib/core/accounts.js'
import { resolveOccasion, occasionLine } from '../lib/channels/occasion.js'
import { renderMaterial as renderZhihu } from '../packages/dsh-fish-river-zhihu/material.js'
import { renderMaterial as renderBili } from '../lib/platforms/bili/browse.js'
import { renderDouyin } from '../lib/platforms/douyin/douyinbrowse.js'
import { buildPrompt } from '../lib/channels/router.js'
import { proactiveSection } from '../lib/talk/proactive.js'
import { renderRecall } from '../lib/mind/recall.js'

/** 统一判据：这是给她看的一段，里面不该有第三人称的她。 */
function assertNoThirdPerson(text, label) {
  const body = String(text ?? '')
  assert.ok(body.length > 0, `${label} 是空的，这条断言会假绿`)
  assert.doesNotMatch(body, /她/, `${label} 里出现了第三人称的「她」：\n${body}`)
}

test('素材开头的「谁的号」两句都是第二人称', () => {
  assertNoThirdPerson(ownerLine('知乎', 'her'), 'ownerLine(her)')
  assertNoThirdPerson(ownerLine('B 站', 'owner'), 'ownerLine(owner)')
  assertNoThirdPerson(whoseAccount('知乎', 'her'), 'whoseAccount(her)')
  assertNoThirdPerson(whoseAccount('B 站', 'owner'), 'whoseAccount(owner)')
})

test('两个号都在时，念给她选的那段不说「她自己的号」', () => {
  const text = choiceText('B 站', [
    { id: 'a', owner: 'her', name: '甲' },
    { id: 'b', owner: 'owner', name: '乙' },
  ])
  assertNoThirdPerson(text, 'choiceText')
  assert.match(text, /你自己的B 站号/)
})

test('场合句里没有第三人称（近人私聊那句原来写的是「离她近的人」）', () => {
  const cases = [
    { channel: 'bili', kind: 'dm', isOwner: true },
    { channel: 'weixin', kind: 'dm', isOwner: true },
    { channel: 'bili', kind: 'dm', personId: 'u_200', config: { channels: { bili: { closeIds: '200' } } } },
    { channel: 'bili', kind: 'dm', personId: 'u_9' },
    { channel: 'qq', kind: 'group' },
    { channel: 'zhihu', kind: 'comment' },
  ]
  for (const c of cases) {
    assertNoThirdPerson(occasionLine(resolveOccasion(c)), `occasionLine(${c.channel}/${c.kind})`)
  }
})

test('三个平台的素材开头、知乎历史那段，都不出现「她」', () => {
  const zhihu = renderZhihu(
    [{ kind: 'history', title: '一条记录' }, { kind: 'hot', title: '一条热榜' }],
    { accountOwner: 'her', zhihu: { owner: 'her' } },
    { ownerLine },
  )
  assertNoThirdPerson(zhihu, '知乎素材（她自己的号）')

  const bili = renderBili([{
    video: { bvid: 'BV1xx411c7mD', title: '一条视频', owner: { name: '甲' }, duration: 60, tname: '生活' },
    desc: '', tags: [], comments: [], danmaku: [], pubdate: null,
  }], { config: { bili: { owner: 'her' } } })
  assertNoThirdPerson(bili, 'B 站素材')

  const douyin = renderDouyin([{ id: '1', title: '一条', author: '甲', like: '1' }], { browse: { douyin: { owner: 'her' } } })
  assertNoThirdPerson(douyin, '抖音素材')
})

test('渠道提示词与空手回合的处境正文都是第二人称', () => {
  const prompt = buildPrompt(
    { channel: 'bili', kind: 'dm', personId: 'u_200', personName: '小林', text: '在吗' },
    [{ role: 'her', text: '嗯' }],
    { config: { channels: { bili: { closeIds: '200' } } }, contextLines: 4 },
  )
  assertNoThirdPerson(prompt, '渠道提示词')

  const section = proactiveSection({
    now: new Date('2026-12-14T21:00:00'),
    state: { idleHours: 6 },
    material: [{ id: 'ev1', type: 'utterance', text: '今天有点累' }],
    loose: [{ id: 'ev2', text: '你问过「在吗」，还没有得到答复。' }],
  })
  assertNoThirdPerson(section, '空手回合处境')
})

test('her_recall 翻出来的话不带第三人称前缀', () => {
  const text = renderRecall([
    { id: 'ev1', date: '2026-12-14', ago: 0, type: 'utterance', text: '我想自己出去走走。' },
    { id: 'ev2', date: '2026-12-13', ago: 1, type: 'heard', text: '今晚回来吃饭吗' },
  ])
  assertNoThirdPerson(text, 'recall')
  assert.match(text, /他说：今晚回来吃饭吗/, '旁听来的要标明是别人说的')
})
