/**
 * R4/R5 W1/W3: bounded owner management port fixtures.
 *
 * 覆盖：MyFish 管理 DTO 的受众过滤与分页上限、样例精确审核（quote hash + review revision）、非 owner 私有
 * 上下文拒绝、缺事件引用拒绝、派生删除状态只报计数。全部离线，无宿主、无产品测试。
 */
import { describe, expect, it } from 'vitest'
import { createMyFishCore, type DiaryCandidate, type ManagementAuthContext } from '../src/index.js'

const ownerAuth = (overrides: Partial<ManagementAuthContext> = {}): ManagementAuthContext => ({
  actor: 'owner',
  audience: 'owner_private',
  sourceEventRef: 'web-cmd-1',
  policyEpoch: 3,
  at: '2026-11-19T00:00:00.000Z',
  ...overrides,
})

async function seeded() {
  const core = createMyFishCore({ now: () => '2026-11-19T00:10:00.000Z' })
  const diary: DiaryCandidate = {
    schema_version: 1,
    candidate_id: 'diary-admin-1',
    base_revision: 'diary-empty-v1',
    event_start: '2026-11-18T10:00:00.000Z',
    event_end: '2026-11-18T11:00:00.000Z',
    text_first_person: '今天一起把一个长期缺口补上了。',
    uncertainty: 'verified',
    source_refs: [{ id: 'src-admin', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }],
    audience: 'owner_private',
    parent_entry_ids: [],
    layer: 'entry',
  }
  const appended = await core.stores.diary.append(diary)
  if (!appended.ok) throw new Error(appended.code)
  const sourceText = '你好呀，今天想聊点什么？'
  const proposed = await core.stores.expression.propose({
    sample: { sample_id: 'sample-admin-1', quote_start: 0, quote_end: 3, text: '你好呀', tags: ['greeting'], audience: 'owner_private' },
    source_ref: { id: 'src-admin', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' },
    source_event_id: 'evt-admin-1',
    source_text: sourceText,
  })
  if (!proposed.ok) throw new Error(proposed.code)
  return core
}

describe('R5 owner management port: bounded read views', () => {
  it('reports revisions, counts and the disabled mood state without memory bodies', async () => {
    const core = await seeded()
    const status = await core.admin.status()
    expect(status).toMatchObject({
      storageMode: 'memory', mood: 'disabled', identityRevision: core.revision,
      diaryEntries: 1, diaryRemoved: 0, personaRuleCount: 0,
      samples: { pending: 1, approved: 0, revoked: 0 },
      diaryQuota: { appended: 1 },
    })
    expect(JSON.stringify(status)).not.toContain('今天一起把一个长期缺口补上了')
  })

  it('filters diary rows by audience and clamps the page window', async () => {
    const core = await seeded()
    const owner = await core.admin.diaryView({ audience: 'owner_private', limit: 1000 })
    expect(owner.entries).toHaveLength(1)
    expect(owner.limits).toEqual({ daily: 3, entry_code_points: 300, injection_tokens: 1200 })
    // A group view never sees the owner-private entry, and paging bounds are enforced by the core too.
    expect((await core.admin.diaryView({ audience: 'group' })).entries).toEqual([])
    expect((await core.admin.diaryView({ audience: 'owner_private', offset: 1, limit: 5 })).entries).toEqual([])
  })

  it('lists sample quotes with their review binding and paging summary', async () => {
    const core = await seeded()
    const view = await core.admin.samplesView({ limit: 10 })
    expect(view.summary).toEqual({ pending: 1, approved: 0, revoked: 0 })
    expect(view.items[0]).toMatchObject({ sample_id: 'sample-admin-1', text: '你好呀', review: 'pending', audience: 'owner_private' })
    expect(view.items[0]!.quote_sha256).toMatch(/^[0-9a-f]{64}$/u)
    expect((await core.admin.personaHistory(10))).toEqual([])
    expect(await core.admin.forgetProgress()).toEqual({ persona_revoked_sources: 0, diary_removed_entries: 0, expression_revoked_samples: 0 })
  })
})

describe('R5 owner management port: exact review mutations', () => {
  it('approves and revokes one sample through the same management surface the QQ intake uses', async () => {
    const core = await seeded()
    const pending = (await core.admin.samplesView()).items[0]!
    const approved = await core.management.execute({
      verb: 'approve-sample',
      sample_id: pending.sample_id,
      quote_sha256: pending.quote_sha256,
      review_revision: pending.review_revision,
      expires_at: '2026-11-19T00:05:00.000Z',
    }, ownerAuth())
    expect(approved).toMatchObject({ disposition: 'accepted', object_id: 'sample-admin-1', policy_epoch: 3 })
    expect((await core.admin.samplesView()).summary).toEqual({ pending: 0, approved: 1, revoked: 0 })
    const approvedView = (await core.admin.samplesView()).items[0]!
    const revoked = await core.management.execute({
      verb: 'revoke-sample',
      sample_id: approvedView.sample_id,
      expected_revision: approvedView.review_revision,
      expires_at: '2026-11-19T00:05:00.000Z',
    }, ownerAuth())
    expect(revoked).toMatchObject({ disposition: 'accepted', object_id: 'sample-admin-1' })
    expect((await core.admin.samplesView()).summary).toEqual({ pending: 0, approved: 0, revoked: 1 })
  })

  it('binds the exact quote hash and refuses a group audience or a missing event reference', async () => {
    const core = await seeded()
    const pending = (await core.admin.samplesView()).items[0]!
    expect(await core.management.execute({ verb: 'approve-sample', sample_id: pending.sample_id, quote_sha256: '0'.repeat(64),
      review_revision: pending.review_revision, expires_at: '2026-11-19T00:05:00.000Z' }, ownerAuth()))
      .toMatchObject({ disposition: 'rejected', code: 'QUOTE_HASH_MISMATCH' })
    expect(await core.management.execute({ verb: 'inspect-sample', sample_id: pending.sample_id }, ownerAuth({ audience: 'group' })))
      .toEqual({ ok: false, code: 'AUTH_NOT_OWNER_PRIVATE' })
    expect(await core.management.execute({ verb: 'inspect-sample', sample_id: pending.sample_id }, ownerAuth({ sourceEventRef: '' })))
      .toEqual({ ok: false, code: 'AUTH_EVENT_REF_MISSING' })
    // A rejected command never mutates review state.
    expect((await core.admin.samplesView()).summary.pending).toBe(1)
  })
})
