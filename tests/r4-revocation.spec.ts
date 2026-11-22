import { describe, expect, it } from 'vitest'
import { createMemoryDomainStore, createMyFishCore, invalidateDerivedSources, derivedDeletionState } from '../src/index.js'
import type { BehaviorEvidence, SourceRef } from '../src/ports.js'

function ref(id: string): SourceRef {
  return { id, revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }
}

function evidence(id: string, at: string, day: string): BehaviorEvidence {
  return { ref: ref(id), kind: 'interaction', at, day, independent_key: id, owner: 'owner-1' }
}

describe('R4 derived invalidation across persona/diary/expression', () => {
  it('propagates one invalidation to all three derived stores and reports per-component stages', async () => {
    const core = createMyFishCore()
    const { persona, diary, expression } = core.stores
    // Persona: publish a rule citing src-shared.
    await persona.recordEvidence(evidence('a1', '2026-11-17T07:00:00.000Z', '2026-11-17'))
    await persona.recordEvidence(evidence('a2', '2026-11-17T09:00:00.000Z', '2026-11-17'))
    await persona.recordEvidence(evidence('a3', '2026-11-17T16:30:00.000Z', '2026-11-18'))
    const head = await persona.activeRulesRecord()
    const pub = await persona.publish({
      schema_version: 1, candidate_id: 'inv1', base_revision: head.revision, policy_revision: 'policy-1',
      changes: [{ op: 'add', rule: { rule_id: 'rule-inv1', category: 'verbosity', instruction: '回复简短。', evidence_refs: [ref('a1'), ref('a2'), ref('a3')] } }],
      proposed_at: '2026-11-18T00:00:00.000Z',
    }, head.revision, { policyEpoch: 1 })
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
})
