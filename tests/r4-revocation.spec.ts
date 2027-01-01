import { describe, expect, it } from 'vitest'
import { createMemoryDomainStore, createMyFishCore, invalidateDerivedSources, derivedDeletionState } from '../src/index.js'
import type { BehaviorEvidence, BehaviorPolicyContext, SourceRef } from '../src/ports.js'
import { behaviorPolicyRevision } from '../src/persona/model.js'

const policy: BehaviorPolicyContext = { enabled: true, ownerId: 'owner-1', policyEpoch: 1 }

function ref(id: string): SourceRef {
  return { id, revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }
}

function evidence(id: string, at: string, day: string): BehaviorEvidence {
  return { ref: ref(id), kind: 'interaction', at, day, independent_key: id, owner: 'owner-1', policy_epoch: 1, policy_revision: behaviorPolicyRevision('owner-1', 1) }
}

describe('R4 derived invalidation across persona/diary/expression', () => {
  it('propagates one invalidation to all three derived stores and reports per-component stages', async () => {
    const core = createMyFishCore()
    const { persona, diary, expression } = core.stores
    // Persona: publish a rule citing src-shared.
    await persona.recordEvidence(evidence('a1', '2026-11-17T07:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('a2', '2026-11-17T09:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('a3', '2026-11-17T16:30:00.000Z', '2026-11-18'), policy)
    const head = await persona.activeRulesRecord()
    const pub = await persona.publish({
      schema_version: 1, candidate_id: 'inv1', base_revision: head.revision, policy_revision: behaviorPolicyRevision('owner-1', 1),
      changes: [{ op: 'add', rule: { rule_id: 'rule-inv1', category: 'verbosity', instruction: '回复简短。', evidence_refs: [ref('a1'), ref('a2'), ref('a3')] } }],
      proposed_at: '2026-11-18T00:00:00.000Z',
    }, head.revision, policy)
    expect(pub.ok).toBe(true)
    // Diary: one entry sourced from src-shared.
    const appended = await diary.append({
      schema_version: 1, candidate_id: 'entry-1', base_revision: 'diary-empty-v1',
      event_start: '2026-11-16T10:00:00.000Z', event_end: '2026-11-16T11:00:00.000Z',
      text_first_person: '这段经历关联被撤的来源。', uncertainty: 'qualified',
      source_refs: [ref('src-shared')], audience: 'owner_private', parent_entry_ids: [], layer: 'entry',
    })
    expect(appended.ok).toBe(true)
    // Expression: an approved sample sourced from src-shared.
    await expression.propose({
      sample: { sample_id: 's-inv', quote_start: 0, quote_end: 2, text: '原文', tags: [], audience: 'owner_private' },
      source_ref: ref('src-shared'), source_event_id: 'evt-inv', source_text: '原文在这里。',
    })
    const sample = expression.inspect('s-inv').sample!
    const approved = await expression.approve('s-inv', { quoteSha256: sample.quote_sha256, reviewRevision: sample.review_revision, audience: 'owner_private', expiresAt: '2026-11-18T01:00:00.000Z' }, { actor: 'owner', audience: 'owner_private', sourceEventRef: 'evt-mgt', policyEpoch: 1, at: '2026-11-18T00:00:00.000Z' })
    expect(approved.disposition).toBe('accepted')

    const result = await invalidateDerivedSources(core.stores, { forget_id: 'forget-1', source_ids: ['src-shared', 'a2'], generation: 11 })
    expect(result.forget_id).toBe('forget-1')
    expect(result.clean).toBe(true)
    expect(result.stages.map((s) => [s.component, s.state])).toEqual([['persona', 'done'], ['diary', 'done'], ['expression', 'done']])
    // Persona: rule cited a2 → dropped. Diary: entry removed. Expression: sample revoked.
    expect((await persona.activeRulesRecord()).rules).toHaveLength(0)
    expect(diary.select({ audience: 'owner_private' })).toEqual([])
    expect(expression.select({ audience: 'owner_private' })).toEqual([])
    const deletion = derivedDeletionState(core.stores)
    expect(deletion.diary_removed_entries).toBe(1)
    expect(deletion.expression_revoked_samples).toBe(1)
    expect(deletion.persona_revoked_sources).toBe(2)
  })

  it('advances the active persona revision when revocation removes one of multiple rules', async () => {
    const storage = createMemoryDomainStore()
    const day1 = createMyFishCore({ storage, now: () => '2026-11-18T04:00:00.000Z' })
    for (const [id, time, day] of [
      ['a1', '2026-11-17T07:00:00.000Z', '2026-11-17'],
      ['a2', '2026-11-17T09:00:00.000Z', '2026-11-17'],
      ['a3', '2026-11-17T16:30:00.000Z', '2026-11-18'],
    ] as const) await day1.stores.persona.recordEvidence(evidence(id, time, day), policy)
    let head = await day1.stores.persona.activeRulesRecord()
    expect((await day1.stores.persona.publish({
      schema_version: 1, candidate_id: 'rule-a', base_revision: head.revision, policy_revision: behaviorPolicyRevision('owner-1', 1),
      changes: [{ op: 'add', rule: { rule_id: 'rule-a', category: 'verbosity', instruction: '第一条固定规则。', evidence_refs: [ref('a1'), ref('a2'), ref('a3')] } }],
      proposed_at: '2026-11-18T00:00:00.000Z',
    }, head.revision, policy)).ok).toBe(true)

    const day2 = createMyFishCore({ storage, now: () => '2026-11-19T04:00:00.000Z' })
    for (const [id, time, day] of [
      ['b1', '2026-11-18T07:00:00.000Z', '2026-11-18'],
      ['b2', '2026-11-18T09:00:00.000Z', '2026-11-18'],
      ['b3', '2026-11-18T16:30:00.000Z', '2026-11-19'],
    ] as const) await day2.stores.persona.recordEvidence(evidence(id, time, day), policy)
    head = await day2.stores.persona.activeRulesRecord()
    expect((await day2.stores.persona.publish({
      schema_version: 1, candidate_id: 'rule-b', base_revision: head.revision, policy_revision: behaviorPolicyRevision('owner-1', 1),
      changes: [{ op: 'add', rule: { rule_id: 'rule-b', category: 'tone', instruction: '第二条固定规则。', evidence_refs: [ref('b1'), ref('b2'), ref('b3')] } }],
      proposed_at: '2026-11-19T00:00:00.000Z',
    }, head.revision, policy)).ok).toBe(true)
    const before = await day2.stores.persona.activeRulesRecord()
    expect(before.rules).toHaveLength(2)

    expect(await day2.stores.persona.invalidateSources(['a1'], 11)).toBe('done')
    const after = await day2.stores.persona.activeRulesRecord()
    expect(after.revision).not.toBe(before.revision)
    expect(after.rules.map((rule) => rule.rule_id)).toEqual(['rule-b'])
    expect((await day2.stores.persona.history()).at(-1)?.kind).toBe('invalidate')
    expect(day2.snapshot({ role: 'brain', audience: 'group', at: '2026-11-19T05:00:00.000Z' }).sections.find((section) => section.id === 'persona-behavior')?.text).toContain('第二条固定规则。')
  })

  it('refuses an empty invalidation (never reports a clean sweep without sources)', async () => {
    const core = createMyFishCore()
    const result = await invalidateDerivedSources(core.stores, { forget_id: 'forget-2', source_ids: [], generation: 1 })
    expect(result.clean).toBe(false)
  })

  it('keeps the deletion state stable so a restore cannot resurrect removed objects', async () => {
    const core = createMyFishCore()
    const { diary } = core.stores
    await diary.append({
      schema_version: 1, candidate_id: 'entry-2', base_revision: 'diary-empty-v1',
      event_start: '2026-11-16T10:00:00.000Z', event_end: '2026-11-16T11:00:00.000Z',
      text_first_person: '将被撤销的条目。', uncertainty: 'qualified',
      source_refs: [ref('src-x')], audience: 'owner_private', parent_entry_ids: [], layer: 'entry',
    })
    await diary.invalidateSources(['src-x'], 3)
    expect(derivedDeletionState(core.stores).diary_removed_entries).toBe(1)
    expect(diary.select({ audience: 'owner_private' })).toEqual([])
  })

  it('drops revoked rows from active arrays, persists compact tombstones and blocks re-injection across restart', async () => {
    const storage = createMemoryDomainStore()
    const core = createMyFishCore({ storage, now: () => '2026-11-18T04:00:00.000Z' })
    const { diary, expression } = core.stores
    expect((await diary.append({
      schema_version: 1,
      candidate_id: 'entry-tomb',
      base_revision: 'diary-empty-v1',
      event_start: '2026-11-16T10:00:00.000Z',
      event_end: '2026-11-16T11:00:00.000Z',
      text_first_person: '这条记录会被撤权移出活跃数组。',
      uncertainty: 'qualified',
      source_refs: [ref('src-tomb')],
      audience: 'owner_private',
      parent_entry_ids: [],
      layer: 'entry',
    })).ok).toBe(true)
    expect((await expression.propose({
      sample: { sample_id: 's-tomb', quote_start: 0, quote_end: 2, text: '原文', tags: [], audience: 'owner_private' },
      source_ref: ref('src-tomb'),
      source_event_id: 'evt-tomb',
      source_text: '原文在这里。',
    })).ok).toBe(true)
    const sample = expression.inspect('s-tomb').sample
    if (sample === null) throw new Error('missing sample')
    const approved = await expression.approve('s-tomb', {
      quoteSha256: sample.quote_sha256,
      reviewRevision: sample.review_revision,
      audience: 'owner_private',
      expiresAt: '2026-11-18T05:00:00.000Z',
    }, { actor: 'owner', audience: 'owner_private', sourceEventRef: 'evt-mgt-tomb', policyEpoch: 1, at: '2026-11-18T04:00:00.000Z' })
    expect(approved.disposition).toBe('accepted')

    const result = await invalidateDerivedSources(core.stores, { forget_id: 'forget-tomb', source_ids: ['src-tomb'], generation: 6 })
    expect(result.clean).toBe(true)
    expect(diary.select({ audience: 'owner_private' })).toEqual([])
    expect(expression.select({ audience: 'owner_private' })).toEqual([])
    expect(diary.record().filter((entry) => !entry.removed)).toEqual([])
    expect(diary.record().filter((entry) => entry.removed)).toHaveLength(1)
    expect(expression.list().filter((entry) => entry.review !== 'revoked')).toEqual([])
    expect(expression.inspect('s-tomb').sample?.review).toBe('revoked')
    expect(derivedDeletionState(core.stores)).toMatchObject({ diary_removed_entries: 1, expression_revoked_samples: 1 })

    const restarted = createMyFishCore({ storage, now: () => '2026-11-18T05:00:00.000Z' })
    await Promise.all([restarted.stores.diary.revision(), restarted.stores.expression.revision()])
    expect(restarted.stores.diary.record().filter((entry) => entry.removed)).toHaveLength(1)
    expect(restarted.stores.expression.inspect('s-tomb').sample?.review).toBe('revoked')
    expect(derivedDeletionState(restarted.stores)).toMatchObject({ diary_removed_entries: 1, expression_revoked_samples: 1 })
    const diaryRetry = await restarted.stores.diary.append({
      schema_version: 1,
      candidate_id: 'entry-tomb-2',
      base_revision: 'diary-empty-v1',
      event_start: '2026-11-16T10:00:00.000Z',
      event_end: '2026-11-16T11:00:00.000Z',
      text_first_person: '相同来源不能再写入。',
      uncertainty: 'qualified',
      source_refs: [ref('src-tomb')],
      audience: 'owner_private',
      parent_entry_ids: [],
      layer: 'entry',
    })
    expect(diaryRetry.ok).toBe(false)
    if (!diaryRetry.ok) expect(diaryRetry.code).toBe('DIARY_SOURCE_REVOKED')
    const expressionRetry = await restarted.stores.expression.propose({
      sample: { sample_id: 's-tomb-2', quote_start: 0, quote_end: 2, text: '原文', tags: [], audience: 'owner_private' },
      source_ref: ref('src-tomb'),
      source_event_id: 'evt-tomb-2',
      source_text: '原文在这里。',
    })
    expect(expressionRetry.ok).toBe(false)
    if (!expressionRetry.ok) expect(expressionRetry.code).toBe('SAMPLE_SOURCE_REVOKED')
  })
})
