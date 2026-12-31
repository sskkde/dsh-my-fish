import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  createMyFishCore,
  DEFAULT_BRAIN_PROMPT,
  DEFAULT_DIALOGUE_PROMPT,
  IDENTITY_REVISION,
} from '../src/index.js'
import type {
  BehaviorCandidate,
  BehaviorEvidence,
  BehaviorPolicyContext,
  DiaryCandidate,
  SnapshotInput,
  SourceRef,
} from '../src/ports.js'
import { behaviorPolicyRevision } from '../src/persona/model.js'

const at = '2026-11-11T00:00:00.000Z'
const policy: BehaviorPolicyContext = { enabled: true, ownerId: 'owner-1', policyEpoch: 1 }
const DIARY_TEXT = '那天我们一起整理了书架。'
const QUOTE = '今天也要一起加油呀。'
const QUOTE_SOURCE = `开场白：${QUOTE}（然后大家继续。）`

function sourceRef(id: string): SourceRef {
  return { id, revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }
}

function evidence(id: string, time: string, day: string): BehaviorEvidence {
  return {
    ref: sourceRef(id),
    kind: 'interaction',
    at: time,
    day,
    independent_key: id,
    owner: 'owner-1',
    policy_epoch: 1,
    policy_revision: behaviorPolicyRevision('owner-1', 1),
  }
}

function behaviorCandidate(base: string, id: string, evidenceIds: readonly string[]): BehaviorCandidate {
  return {
    schema_version: 1,
    candidate_id: id,
    base_revision: base,
    policy_revision: behaviorPolicyRevision('owner-1', 1),
    changes: [{
      op: 'add',
      rule: {
        rule_id: `rule-${id}`,
        category: 'verbosity',
        instruction: '回复保持两句话以内。',
        evidence_refs: evidenceIds.map((item) => sourceRef(item)),
      },
    }],
    proposed_at: '2026-11-18T00:00:00.000Z',
  }
}

function diaryCandidate(): DiaryCandidate {
  return {
    schema_version: 1,
    candidate_id: 'diary-1',
    base_revision: 'diary-empty-v1',
    event_start: '2026-11-16T10:00:00.000Z',
    event_end: '2026-11-16T11:00:00.000Z',
    text_first_person: DIARY_TEXT,
    uncertainty: 'qualified',
    source_refs: [sourceRef('diary-1-src')],
    audience: 'owner_private',
    parent_entry_ids: [],
    layer: 'entry',
  }
}

async function seedDialogueStores(core: ReturnType<typeof createMyFishCore>): Promise<void> {
  const { persona } = core.stores
  await persona.recordEvidence(evidence('e1', '2026-11-17T07:00:00.000Z', '2026-11-17'), policy)
  await persona.recordEvidence(evidence('e2', '2026-11-17T09:00:00.000Z', '2026-11-17'), policy)
  await persona.recordEvidence(evidence('e3', '2026-11-17T16:30:00.000Z', '2026-11-18'), policy)
  const head = await persona.activeRulesRecord()
  const published = await persona.publish(behaviorCandidate(head.revision, 'c1', ['e1', 'e2', 'e3']), head.revision, policy)
  expect(published).toMatchObject({ ok: true })

  const appended = await core.stores.diary.append(diaryCandidate())
  expect(appended.ok).toBe(true)

  const proposed = await core.stores.expression.propose({
    sample: {
      sample_id: 'sample-1',
      quote_start: 4,
      quote_end: 4 + [...QUOTE].length,
      text: QUOTE,
      tags: ['鼓励'],
      audience: 'owner_private',
    },
    source_ref: sourceRef('sample-1-src'),
    source_event_id: 'sample-event-1',
    source_text: QUOTE_SOURCE,
  })
  expect(proposed.ok).toBe(true)
  const sample = core.stores.expression.inspect('sample-1').sample!
  const approved = await core.stores.expression.approve('sample-1', {
    quoteSha256: createHash('sha256').update(QUOTE, 'utf8').digest('hex'),
    reviewRevision: sample.review_revision,
    audience: 'owner_private',
    expiresAt: '2099-01-01T00:00:00.000Z',
  }, {
    actor: 'owner',
    audience: 'owner_private',
    sourceEventRef: 'qq:private:sample-event-1',
    policyEpoch: 1,
    at: '2026-11-18T00:00:00.000Z',
  })
  expect(approved.disposition).toBe('accepted')
}

describe('R2 immutable persona snapshots', () => {
  it('returns the same revision and fields for repeated identical input', () => {
    const core = createMyFishCore()
    const input: SnapshotInput = { role: 'brain', audience: 'group', at }
    const first = core.snapshot(input)
    const second = core.snapshot(input)

    expect(second.revision).toBe(first.revision)
    expect(second).toEqual(first)
  })

  it('freezes the snapshot and its arrays and entries', () => {
    const snapshot = createMyFishCore().snapshot({ role: 'dialogue', audience: 'private', at })

    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot.sections)).toBe(true)
    expect(Object.isFrozen(snapshot.diary)).toBe(true)
    expect(snapshot.sections.every((section) => Object.isFrozen(section))).toBe(true)
  })

  it('starts with no diary entries and no mood timestamp', () => {
    const snapshot = createMyFishCore().snapshot({ role: 'dialogue', audience: 'private', at })

    expect(snapshot.diary).toEqual([])
    expect(snapshot.moodAsOf).toBeNull()
  })

  it('keeps role sections audience-neutral without exposing private material', () => {
    const core = createMyFishCore()
    const group = core.snapshot({ role: 'dialogue', audience: 'group', at })
    const privateAudience = core.snapshot({ role: 'dialogue', audience: 'private', at })

    expect(group.sections).toEqual(privateAudience.sections)
  })

  it('keeps the same content revision at a different wall-clock time (a new generation reads the published snapshot)', () => {
    const core = createMyFishCore()
    const first = core.snapshot({ role: 'dialogue', audience: 'group', at: '2026-11-19T00:00:00.000Z' })
    const later = core.snapshot({ role: 'dialogue', audience: 'group', at: '2026-11-19T03:00:00.000Z' })
    expect(later.revision).toBe(first.revision)
    expect(core.snapshot({ role: 'dialogue', audience: 'private', at: '2026-11-19T00:00:00.000Z' }).revision).not.toBe(first.revision)
  })

  it('changes sections and revision when the role changes', () => {
    const core = createMyFishCore()
    const brain = core.snapshot({ role: 'brain', audience: 'private', at })
    const dialogue = core.snapshot({ role: 'dialogue', audience: 'private', at })

    expect(brain.sections).not.toEqual(dialogue.sections)
    expect(brain.revision).not.toBe(dialogue.revision)
  })

  it('pins the shared prompt baseline in the identity section only', () => {
    const core = createMyFishCore()
    const dialogue = core.snapshot({ role: 'dialogue', audience: 'private', at })
    const brain = core.snapshot({ role: 'brain', audience: 'private', at })
    const dialogueIdentity = dialogue.sections.find((section) => section.id === 'identity')?.text ?? ''
    const brainIdentity = brain.sections.find((section) => section.id === 'identity')?.text ?? ''

    expect(IDENTITY_REVISION).toBe('r2-prompts-v9')
    expect(dialogueIdentity).toBe(DEFAULT_DIALOGUE_PROMPT)
    expect(dialogueIdentity).toContain('提示词基线：r2-prompts-v9。')
    expect(dialogueIdentity).toContain('send_bubble({ text })')
    expect(dialogueIdentity).not.toContain('pause_ms')
    expect(dialogueIdentity).toContain('react_emoji({ emoji })')
    expect(dialogueIdentity).toContain('react_emoji 仅限群聊使用')
    expect(dialogueIdentity).toContain('私聊不要调用 react_emoji，直接用 send_bubble({ text }) 回复')
    expect(dialogueIdentity).toContain("finish_turn({ mode: 'done' | 'silent' })")
    expect(dialogueIdentity).toContain('普通闲聊私聊一轮 1–4 条短句')
    expect(dialogueIdentity).toContain('群聊更克制，1–2 条')
    expect(dialogueIdentity).toContain('禁止 finish_turn(mode="silent")')
    expect(dialogueIdentity).toContain('result_delivery')
    expect(dialogueIdentity).toContain('私聊允许 1–3 条自然短句气泡')
    expect(dialogueIdentity).toContain('群聊 1–2 条')
    expect(dialogueIdentity).toContain('绝不编造或扩写未给定的事实')
    expect(dialogueIdentity).toContain('长报告被静默封存时')
    expect(dialogueIdentity).toContain('完整报告已留档，需要看文件随时说')
    expect(dialogueIdentity).toContain('如实告知删除了哪条记录')
    expect(dialogueIdentity).toContain('刚接下轻查询')
    expect(dialogueIdentity).toContain('不说“已排队”“任务已受理”“工单”等机器内部术语')
    expect(dialogueIdentity).toContain('send_sticker({ tag })')
    expect(dialogueIdentity).toContain('宿主本轮提供的可用标签列表')
    expect(dialogueIdentity).toContain('单轮最多发 1 张')
    expect(dialogueIdentity).toContain("单独发后 finish_turn({ mode: 'done' }) 收口")
    expect(dialogueIdentity).toContain('按当下情绪自然点缀')
    expect(dialogueIdentity).toContain('别每轮都用')
    expect(brainIdentity).toBe(DEFAULT_BRAIN_PROMPT)
    expect(brainIdentity).toContain('默认通用工作区 general')
    expect(brainIdentity).toContain('create_project=true')
    expect(brainIdentity).toContain('workspace_update')
    expect(brainIdentity).toContain('request_trash_workspace')
    expect(brainIdentity).toContain('delivery_mode')
    expect(brainIdentity).toContain('deliver_artifact')
    expect(brainIdentity).toContain('read_ticket_report')
    expect(brainIdentity).toContain('memory_search')
    expect(brainIdentity).toContain('memory_forget')
    expect(brainIdentity).toContain('表情包库治理')
    expect(brainIdentity).toContain('主人私聊可请求查库')
    expect(brainIdentity).toContain('群聊严格只读')
    expect(brainIdentity).toContain('普通截图/相册图默认不自动入库')
    expect(brainIdentity).toContain('必须等用户明确指示')
    expect(brainIdentity).not.toContain('send_bubble')
    expect(brainIdentity).not.toContain('react_emoji')
  })
})

describe('R2 base prompt override', () => {
  it('replaces the role base prompt when non-empty and falls back to the built-in prompt otherwise', () => {
    const core = createMyFishCore()

    const customBrain = '自定义大脑职责：只做受控决策，不直接回复用户。'
    const brain = core.snapshot({ role: 'brain', audience: 'private', at, basePromptOverride: customBrain })
    expect(brain.sections.filter((section) => section.id === 'identity').map((section) => section.text)).toEqual([customBrain])

    const defaultBrain = core.snapshot({ role: 'brain', audience: 'private', at })
    expect(defaultBrain.sections.find((section) => section.id === 'identity')?.text).toBe(DEFAULT_BRAIN_PROMPT)
    const emptyBrain = core.snapshot({ role: 'brain', audience: 'private', at, basePromptOverride: '   ' })
    expect(emptyBrain.sections.find((section) => section.id === 'identity')?.text).toBe(DEFAULT_BRAIN_PROMPT)

    const customDialogue = '自定义对话职责：自然、简洁地表达。'
    const dialogue = core.snapshot({ role: 'dialogue', audience: 'private', at, basePromptOverride: customDialogue })
    expect(dialogue.sections.find((section) => section.id === 'identity')?.text).toBe(customDialogue)
    const defaultDialogue = core.snapshot({ role: 'dialogue', audience: 'private', at })
    expect(defaultDialogue.sections.find((section) => section.id === 'identity')?.text).toBe(DEFAULT_DIALOGUE_PROMPT)
  })

  it('hashes the override into revision while keeping identical content stable', () => {
    const core = createMyFishCore()
    const first = core.snapshot({ role: 'brain', audience: 'private', at, basePromptOverride: '版本一' })
    const same = core.snapshot({ role: 'brain', audience: 'private', at: '2026-11-11T03:00:00.000Z', basePromptOverride: '版本一' })
    const changed = core.snapshot({ role: 'brain', audience: 'private', at, basePromptOverride: '版本二' })
    const fallback = core.snapshot({ role: 'brain', audience: 'private', at })

    expect(same.revision).toBe(first.revision)
    expect(changed.revision).not.toBe(first.revision)
    expect(fallback.revision).not.toBe(first.revision)
  })

  it('preserves Persona, Dialogue-only diary and expression sections under an override', async () => {
    const core = createMyFishCore()
    await seedDialogueStores(core)

    const dialogue = core.snapshot({ role: 'dialogue', audience: 'private', at, basePromptOverride: '自定义对话职责' })
    expect(dialogue.sections.find((section) => section.id === 'identity')?.text).toBe('自定义对话职责')
    expect(dialogue.sections.find((section) => section.id === 'persona-behavior')?.text).toContain('两句话以内')
    expect(dialogue.sections.find((section) => section.id === 'diary')?.text).toContain(DIARY_TEXT)
    expect(dialogue.sections.find((section) => section.id === 'expression-samples')?.text).toContain(QUOTE)

    const brain = core.snapshot({ role: 'brain', audience: 'private', at, basePromptOverride: '自定义大脑职责' })
    expect(brain.sections.find((section) => section.id === 'persona-behavior')?.text).toContain('两句话以内')
    expect(brain.sections.some((section) => section.id === 'diary')).toBe(false)
    expect(brain.sections.some((section) => section.id === 'expression-samples')).toBe(false)
  })

  it('always keeps the independent onboarding-profile section under a role override', async () => {
    const core = createMyFishCore()
    const initial = await core.admin.profile()
    const saved = await core.profileWrite.save({ aiName: '小鱼', ownerAddress: '老板' }, initial.revision, {
      actor: 'owner',
      audience: 'owner_private',
    })
    expect(saved.ok).toBe(true)

    for (const role of ['brain', 'dialogue'] as const) {
      const snapshot = core.snapshot({ role, audience: 'private', at, basePromptOverride: '自定义角色职责' })
      expect(snapshot.sections.find((section) => section.id === 'identity')?.text).toBe('自定义角色职责')
      const profile = snapshot.sections.find((section) => section.id === 'onboarding-profile')
      expect(profile).toBeDefined()
      expect(profile?.text).toContain('小鱼')
      expect(profile?.text).toContain('老板')
    }
  })
})
