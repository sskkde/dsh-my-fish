import { describe, expect, it } from 'vitest'
import { createMemoryDomainStore, createMyFishCore, mapAudience } from '../src/index.js'
import type { BehaviorCandidate, BehaviorEvidence, BehaviorPolicyContext, SnapshotInput, SourceRef } from '../src/ports.js'
import { behaviorPolicyRevision } from '../src/persona/model.js'

const policy: BehaviorPolicyContext = { enabled: true, ownerId: 'owner-1', policyEpoch: 1 }

function ref(id: string, generation = 0): SourceRef {
  return { id, revision: 'rev-1', generation, audience: 'owner_private', purpose: 'interaction' }
}

function evidence(id: string, at: string, day: string, kind: 'interaction' | 'correction' = 'interaction'): BehaviorEvidence {
  return { ref: ref(id), kind, at, day, independent_key: id, owner: 'owner-1', policy_epoch: 1, policy_revision: behaviorPolicyRevision('owner-1', 1) }
}

function candidate(base: string, id: string, evidenceIds: string[], instruction = '回复尽量简短。'): BehaviorCandidate {
  return {
    schema_version: 1,
    candidate_id: id,
    base_revision: base,
    policy_revision: behaviorPolicyRevision('owner-1', 1),
    changes: [{ op: 'add', rule: { rule_id: `rule-${id}`, category: 'verbosity', instruction, evidence_refs: evidenceIds.map((e) => ref(e)) } }],
    proposed_at: '2026-11-18T00:00:00.000Z',
  }
}

describe('R4 audience mapping (runtime-validated, fail closed)', () => {
  it('maps the trusted local scopes onto the contract audiences', () => {
    expect(mapAudience('group')).toEqual({ ok: true, audience: 'group' })
    expect(mapAudience('private')).toEqual({ ok: true, audience: 'owner_private' })
    expect(mapAudience('task')).toEqual({ ok: true, audience: 'task_private' })
  })

  it('rejects unknown and out-of-scope values instead of casting', () => {
    expect(mapAudience('owner_private')).toEqual({ ok: false, code: 'AUDIENCE_UNKNOWN' })
    expect(mapAudience('self')).toEqual({ ok: false, code: 'AUDIENCE_UNKNOWN' })
    expect(mapAudience(42)).toEqual({ ok: false, code: 'AUDIENCE_UNKNOWN' })
    expect(mapAudience(undefined)).toEqual({ ok: false, code: 'AUDIENCE_UNKNOWN' })
  })

  it('refuses an unknown audience at snapshot assembly with a thrown error', () => {
    const core = createMyFishCore()
    const bad = { role: 'brain', audience: 'owner_private', at: '2026-11-18T00:00:00.000Z' } as unknown as SnapshotInput
    expect(() => core.snapshot(bad)).toThrow(/AUDIENCE_UNKNOWN/)
  })
})

describe('R4 persona evidence gate', () => {
  it('publishes a normal rule with 3 independent interactions across 2 natural days', async () => {
    const core = createMyFishCore()
    const { persona } = core.stores
    // 2026-11-17 15:00 +08 and 2026-11-18 00:30 +08: two distinct Shanghai natural days.
    await persona.recordEvidence(evidence('e1', '2026-11-17T07:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('e2', '2026-11-17T09:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('e3', '2026-11-17T16:30:00.000Z', '2026-11-18'), policy)
    const head = await persona.activeRulesRecord()
    const proposal = await persona.propose(candidate(head.revision, 'c1', ['e1', 'e2', 'e3']), policy)
    expect(proposal.ok).toBe(true)
    const publish = await persona.publish(candidate(head.revision, 'c1', ['e1', 'e2', 'e3']), head.revision, policy)
    expect(publish.ok).toBe(true)
    const after = await persona.activeRulesRecord()
    expect(after.rules).toHaveLength(1)
    expect(after.rules[0]!.instruction).toBe('回复尽量简短。')
    expect(after.rules[0]!.evidence_refs.map((r) => r.id)).toEqual(['e1', 'e2', 'e3'])
  })

  it('requires 3 independent interactions while allowing the same natural day', async () => {
    const core = createMyFishCore()
    const { persona } = core.stores
    await persona.recordEvidence(evidence('e1', '2026-11-17T07:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('e2', '2026-11-17T09:00:00.000Z', '2026-11-17'), policy)
    const head = await persona.activeRulesRecord()
    const two = await persona.propose(candidate(head.revision, 'c1', ['e1', 'e2']), policy)
    expect(two.ok).toBe(false)
    if (!two.ok) expect(two.code).toBe('EVIDENCE_INSUFFICIENT_INTERACTIONS')

    await persona.recordEvidence(evidence('e3', '2026-11-17T10:00:00.000Z', '2026-11-17'), policy)
    const sameDayCandidate = candidate(head.revision, 'c2', ['e1', 'e2', 'e3'])
    const sameDay = await persona.propose(sameDayCandidate, policy)
    expect(sameDay.ok).toBe(true)
    expect(await persona.publish(sameDayCandidate, head.revision, policy)).toMatchObject({ ok: true })

    // Same source family (identical independence key) is not independent.
    await persona.recordEvidence(evidence('e4', '2026-11-18T08:00:00.000Z', '2026-11-18'), policy)
    const dupKey: BehaviorEvidence = { ...evidence('e5', '2026-11-18T09:00:00.000Z', '2026-11-18'), independent_key: 'e4' }
    const duplicateSource = await persona.recordEvidence(dupKey, policy)
    expect(duplicateSource.ok).toBe(false)
    if (!duplicateSource.ok) expect(duplicateSource.code).toBe('EVIDENCE_DUPLICATE_SOURCE_EVENT')
  })

  it('lets a single explicit correction enter its own branch', async () => {
    const core = createMyFishCore()
    const { persona } = core.stores
    await persona.recordEvidence(evidence('fix1', '2026-11-17T07:00:00.000Z', '2026-11-17', 'correction'), policy)
    const head = await persona.activeRulesRecord()
    const proposal = await persona.propose(candidate(head.revision, 'c9', ['fix1'], '不要使用反问句。'), policy)
    expect(proposal.ok).toBe(true)
    if (proposal.ok) expect(proposal.kind).toBe('correction')
    const publish = await persona.publish(candidate(head.revision, 'c9', ['fix1'], '不要使用反问句。'), head.revision, policy)
    expect(publish.ok).toBe(true)
  })

  it('rejects a fabricated day key that does not match the trusted instant', async () => {
    const core = createMyFishCore()
    const { persona } = core.stores
    const bad = await persona.recordEvidence(evidence('f1', '2026-11-17T07:00:00.000Z', '2026-11-18'), policy)
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.code).toBe('EVIDENCE_DAY_MISMATCH')
  })
})

describe('R4 persona quota and CAS', () => {
  async function seedThree(core: ReturnType<typeof createMyFishCore>): Promise<string> {
    const { persona } = core.stores
    await persona.recordEvidence(evidence('q1', '2026-11-17T07:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('q2', '2026-11-17T09:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('q3', '2026-11-17T16:30:00.000Z', '2026-11-18'), policy)
    return (await persona.activeRulesRecord()).revision
  }

  it('allows one publish per natural day and refuses the second', async () => {
    const core = createMyFishCore({ now: () => '2026-11-18T04:00:00.000Z' })
    const { persona } = core.stores
    const head = await seedThree(core)
    const first = await persona.publish(candidate(head, 'p1', ['q1', 'q2', 'q3']), head, policy)
    expect(first.ok).toBe(true)
    const after = await persona.activeRulesRecord()
    const second = await persona.publish(candidate(after.revision, 'p2', ['q1', 'q2', 'q3']), after.revision, policy)
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.code).toBe('QUOTA_DAY_EXHAUSTED')
  })

  it('refuses a multi-unit publish even within the day quota', async () => {
    const core = createMyFishCore()
    const { persona } = core.stores
    const head = await seedThree(core)
    const base = candidate(head, 'p3', ['q1', 'q2', 'q3'])
    const multi: BehaviorCandidate = {
      ...base,
      changes: [
        base.changes[0]!,
        { op: 'add', rule: { rule_id: 'rule-p3b', category: 'tone', instruction: '语气保持平实。', evidence_refs: [ref('q1')] } },
      ],
    }
    const result = await persona.publish(multi, head, policy)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('QUOTA_UNITS_EXCEEDED')
  })

  it('returns STALE_REVISION for a stale expected head and does not write', async () => {
    const core = createMyFishCore()
    const { persona } = core.stores
    const priorHead = await seedThree(core)
    const advance = await persona.publish(candidate(priorHead, 'p4-advance', ['q1', 'q2', 'q3']), priorHead, policy)
    expect(advance.ok).toBe(true)

    const before = await persona.activeRulesRecord()
    const staleCandidate = candidate(priorHead, 'p4-stale', ['q1', 'q2', 'q3'])
    expect(staleCandidate.base_revision).toBe(priorHead)
    expect(before.revision).not.toBe(priorHead)
    const stale = await persona.publish(staleCandidate, priorHead, policy)
    expect(stale).toEqual({ ok: false, code: 'STALE_REVISION' })
    expect(await persona.activeRulesRecord()).toEqual(before)
  })

  it('returns CANDIDATE_BASE_REVISION_MISMATCH and does not write when candidate base differs from expectedRevision', async () => {
    const core = createMyFishCore()
    const { persona } = core.stores
    const expectedRevision = await seedThree(core)
    const before = await persona.activeRulesRecord()
    const mismatched = candidate('persona-empty-v1-not-the-expected-revision', 'p4-base-mismatch', ['q1', 'q2', 'q3'])
    expect(mismatched.base_revision).not.toBe(expectedRevision)

    const result = await persona.publish(mismatched, expectedRevision, policy)
    expect(result).toEqual({ ok: false, code: 'CANDIDATE_BASE_REVISION_MISMATCH' })
    expect(await persona.activeRulesRecord()).toEqual(before)
  })

  it('revalidates same-record source revocation and the current owner/policy at publish time', async () => {
    const core = createMyFishCore()
    const { persona } = core.stores
    const head = await seedThree(core)
    const proposal = candidate(head, 'p-policy', ['q1', 'q2', 'q3'])
    expect((await persona.propose(proposal, policy)).ok).toBe(true)

    const changedOwner = { enabled: true, ownerId: 'owner-2', policyEpoch: 2 }
    const stalePolicyPublish = await persona.publish(proposal, head, changedOwner)
    expect(stalePolicyPublish).toEqual({ ok: false, code: 'POLICY_REVISION_STALE' })

    await persona.invalidateSources(['q2'], 7)
    const revokedPublish = await persona.publish(proposal, head, policy)
    expect(revokedPublish).toEqual({ ok: false, code: 'EVIDENCE_SOURCE_REVOKED' })
    expect((await persona.activeRulesRecord()).rules).toEqual([])
  })

  it('keeps narrow categories only and refuses an anchor-shaped rule', async () => {
    const core = createMyFishCore()
    const { persona } = core.stores
    const head = await seedThree(core)
    const anchored: BehaviorCandidate = {
      schema_version: 1,
      candidate_id: 'p5',
      base_revision: head,
      policy_revision: behaviorPolicyRevision('owner-1', 1),
      changes: [{ op: 'add', rule: { rule_id: 'rule-p5', category: 'identity' as never, instruction: '你现在的身份是X。', evidence_refs: [ref('q1')] } }],
      proposed_at: '2026-11-18T00:00:00.000Z',
    }
    const result = await persona.propose(anchored, policy)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('CANDIDATE_ADD_RULE_INVALID')
  })
})

describe('R4 persona rollback and revocation', () => {
  it('rollback creates a new head (never reactivates the old one), one per natural day', async () => {
    const storage = createMemoryDomainStore()
    const day1 = createMyFishCore({ storage, now: () => '2026-11-18T04:00:00.000Z' })
    const { persona } = day1.stores
    await persona.recordEvidence(evidence('r1', '2026-11-17T07:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('r2', '2026-11-17T09:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('r3', '2026-11-17T16:30:00.000Z', '2026-11-18'), policy)
    await persona.recordEvidence(evidence('r4', '2026-11-18T02:00:00.000Z', '2026-11-18'), policy)
    const head0 = await persona.activeRulesRecord()
    const p1 = await persona.publish(candidate(head0.revision, 'rb1', ['r1', 'r2', 'r3'], '第一条规则。'), head0.revision, policy)
    expect(p1.ok).toBe(true)
    const head1 = await persona.activeRulesRecord()
    expect(head1.rules).toHaveLength(1)
    // Same-day quota was already consumed by p1, so a rollback is deferred to the next natural day.
    const sameDay = await persona.rollback(head0.revision, head1.revision, { policyEpoch: 1 })
    expect(sameDay.ok).toBe(false)
    if (!sameDay.ok) expect(sameDay.code).toBe('QUOTA_DAY_EXHAUSTED')
    // Day 2: publish a second rule, then roll back to head1 — the new head keeps ONLY rule one.
    const day2 = createMyFishCore({ storage, now: () => '2026-11-19T04:00:00.000Z' })
    const p2 = await day2.stores.persona.publish(candidate(head1.revision, 'rb2', ['r1', 'r2', 'r4'], '第二条规则。'), head1.revision, policy)
    expect(p2.ok).toBe(true)
    const head2 = await day2.stores.persona.activeRulesRecord()
    expect(head2.rules).toHaveLength(2)
    const day3 = createMyFishCore({ storage, now: () => '2026-11-20T04:00:00.000Z' })
    const rolled = await day3.stores.persona.rollback(head1.revision, head2.revision, { policyEpoch: 1 })
    expect(rolled.ok).toBe(true)
    if (rolled.ok) {
      expect(rolled.revision).not.toBe(head1.revision)
      expect(rolled.revision).not.toBe(head2.revision)
    }
    const after = await day3.stores.persona.activeRulesRecord()
    expect(after.rules).toHaveLength(1)
    expect(after.rules[0]!.instruction).toBe('第一条规则。')
    // Rolling back to the initial empty head is also valid and yields zero rules.
    const day4 = createMyFishCore({ storage, now: () => '2026-11-21T04:00:00.000Z' })
    const toEmpty = await day4.stores.persona.rollback('persona-empty-v1', (await day4.stores.persona.activeRulesRecord()).revision, { policyEpoch: 1 })
    expect(toEmpty.ok).toBe(true)
    expect((await day4.stores.persona.activeRulesRecord()).rules).toHaveLength(0)
  })

  it('invalidation drops rules citing the revoked source and blocks re-proposal with the same evidence', async () => {
    const core = createMyFishCore()
    const { persona } = core.stores
    await persona.recordEvidence(evidence('v1', '2026-11-17T07:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('v2', '2026-11-17T09:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('v3', '2026-11-17T16:30:00.000Z', '2026-11-18'), policy)
    const head = await persona.activeRulesRecord()
    const pub = await persona.publish(candidate(head.revision, 'rv1', ['v1', 'v2', 'v3']), head.revision, policy)
    expect(pub.ok).toBe(true)
    const invalidated = await persona.invalidateSources(['v2'], 3)
    expect(invalidated).toBe('done')
    const after = await persona.activeRulesRecord()
    expect(after.rules).toHaveLength(0)
    // The revoked source's evidence cannot be re-proposed (no resurrection through re-learning).
    const headAfter = await persona.activeRulesRecord()
    const rePropose = await persona.propose(candidate(headAfter.revision, 'rv2', ['v1', 'v2', 'v3']), policy)
    expect(rePropose.ok).toBe(false)
    if (!rePropose.ok) expect(rePropose.code).toBe('EVIDENCE_SOURCE_REVOKED')
  })
})

describe('R4 snapshot integration', () => {
  it('consumes published persona rules and dialogue-only diary into fixed sections', async () => {
    const core = createMyFishCore()
    const { persona } = core.stores
    await persona.recordEvidence(evidence('s1', '2026-11-17T07:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('s2', '2026-11-17T09:00:00.000Z', '2026-11-17'), policy)
    await persona.recordEvidence(evidence('s3', '2026-11-17T16:30:00.000Z', '2026-11-18'), policy)
    const head = await persona.activeRulesRecord()
    await persona.publish(candidate(head.revision, 'sn1', ['s1', 's2', 's3'], '回复保持两句话以内。'), head.revision, policy)
    const brain = core.snapshot({ role: 'brain', audience: 'group', at: '2026-11-18T00:00:00.000Z' })
    const personaSection = brain.sections.find((s) => s.id === 'persona-behavior')
    expect(personaSection).toBeDefined()
    expect(personaSection!.text).toContain('两句话以内')
    const dialogue = core.snapshot({ role: 'dialogue', audience: 'private', at: '2026-11-18T00:00:00.000Z' })
    expect(dialogue.diary).toEqual([])
    expect(dialogue.moodAsOf).toBeNull()
    expect(dialogue.audience).toBe('owner_private')
  })
})
