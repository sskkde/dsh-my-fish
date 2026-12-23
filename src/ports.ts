import type {
  BaseProfileFields,
  OnboardingProfileRecord,
  OnboardingStatus,
  OvSyncState,
  OvSyncStatus,
  ProfileUpdatedBy,
  ProfileWriteAuthContext,
  ProfileWriteInput,
  ProfileWriteResult,
} from './profile/model.js'

export type {
  BaseProfileFields,
  OnboardingProfileRecord,
  OnboardingStatus,
  OvSyncState,
  OvSyncStatus,
  ProfileUpdatedBy,
  ProfileWriteAuthContext,
  ProfileWriteInput,
  ProfileWriteResult,
}

export type Role = 'brain' | 'dialogue'
/** The host's local conversation scope (SA RoleOpenInput). One-way mapped to the contract audience below. */
export type Audience = 'group' | 'private' | 'task'
/** The contract audience (接口契约 §9/§10). Only the mapping in `mapAudience` may produce it — no casts. */
export type ContractAudience = 'group' | 'owner_private' | 'task_private'

/**
 * R4D-02: explicit runtime-validated mapping from the trusted local scope to the contract audience. Unknown or
 * out-of-scope values are refused (fail closed); a contract value passed where a local value is expected is itself
 * unknown. TypeScript types never stand in for audience authorization.
 */
export function mapAudience(audience: unknown): { ok: true; audience: ContractAudience } | { ok: false; code: 'AUDIENCE_UNKNOWN' } {
  if (audience === 'group') return { ok: true, audience: 'group' }
  if (audience === 'private') return { ok: true, audience: 'owner_private' }
  if (audience === 'task') return { ok: true, audience: 'task_private' }
  return { ok: false, code: 'AUDIENCE_UNKNOWN' }
}

export interface PromptSection {
  readonly id: string
  readonly text: string
}

export interface DiaryEntry {
  /** Stable, non-content entry identity used only for withdrawal fences. */
  readonly entry_id: string
  readonly at: string
  readonly text: string
}

export interface SnapshotInput {
  readonly role: Role
  readonly audience: Audience
  readonly at: string
  readonly basePromptOverride?: string
  /** Direct callers (tests/embeddings) may supply the profile; the core always injects its own durable record. */
  readonly profile?: OnboardingProfileRecord
}

/** Controlled profile-write surface: only a verified owner-private management path may call it. */
export interface MyFishProfileWriteSurface {
  save(
    input: BaseProfileFields | ProfileWriteInput,
    expectedRevision: string | undefined,
    auth: ProfileWriteAuthContext,
    options?: { readonly status?: OnboardingStatus; readonly updatedBy?: ProfileUpdatedBy },
  ): Promise<ProfileWriteResult>
  setStatus(
    status: OnboardingStatus,
    expectedRevision: string | undefined,
    auth: ProfileWriteAuthContext,
    options?: { readonly updatedBy?: ProfileUpdatedBy },
  ): Promise<ProfileWriteResult>
  updateOvSync(sync: OvSyncStatus, expectedRevision: string | undefined): Promise<ProfileWriteResult>
}

/**
 * §8.4 management surface on the same in-process `myFishCore` port: the SA trusted intake parses and executes owner
 * control commands THROUGH this port — it never re-implements approval state or reaches into stores directly.
 */
export interface MyFishManagementSurface {
  parse(text: string): { ok: true; command: MyFishManagementCommand } | { ok: false; code: string }
  execute(command: MyFishManagementCommand, auth: ManagementAuthContext): Promise<ManagementReceipt | InspectPreviewResult | { ok: false; code: string }>
}

export type MyFishManagementCommand = {
  readonly verb: 'inspect-sample-pending'
} | {
  readonly verb: 'inspect-sample'
  readonly sample_id: string
} | {
  readonly verb: 'approve-sample'
  readonly sample_id: string
  readonly quote_sha256: string
  readonly review_revision: string
  readonly expires_at: string
} | {
  readonly verb: 'revoke-sample'
  readonly sample_id: string
  readonly expected_revision: string
  readonly expires_at: string
}

export type InspectPreviewResult = {
  readonly verb: 'inspect-sample-pending' | 'inspect-sample'
  readonly sample_id: string | null
  readonly quote_sha256: string | null
  readonly source_ref: string | null
  readonly review_revision: string | null
  readonly audience: ContractAudience | null
  readonly text: string | null
}

/** The core plugin's host-facing surface: read-only snapshot plus the bounded Persona/Diary/Expression ports. */
export interface MyFishCore {
  readonly revision: string
  /** Where the bounded aggregates are persisted (a real profile reports `domain`, tests report their own mode). */
  readonly storage: { readonly mode: StorageMode }
  snapshot(input: SnapshotInput): PersonaSnapshot
  /** §8.4: the owner management control surface (trusted intake only). */
  readonly management: MyFishManagementSurface
  /** T01: controlled onboarding-profile writes (save/setStatus/updateOvSync). */
  readonly profileWrite: MyFishProfileWriteSurface
  /** R5: the bounded, audience-checked owner view over persona/diary/sample state. */
  readonly admin: MyFishAdminSurface
  /**
   * 2026-11-21 real-run fix: deterministic ingestion of one canonical owner interaction (diary entry + pending quote
   * sample). The runtime calls it only for trusted, owner-bound inbounds; duplicates and non-notable input close
   * idempotently, and every refusal carries its closed code.
   */
  observeInteraction(input: InteractionObservation): Promise<InteractionObservationResult>
}

/** One canonical owner interaction offered for deterministic diary/sample and optional Persona ingestion. */
export interface InteractionObservation {
  readonly inbound_id: string
  readonly source_event_id: string | null
  readonly text: string
  readonly audience: ContractAudience
  readonly at: string
  readonly source_revision: string
  readonly source_generation: number
  /** Only the trusted Router may attach this; guards are synchronous, read-only live checks and are never persisted. */
  readonly persona_learning?: {
    readonly enabled: boolean
    readonly owner_id: string
    readonly policy_epoch: number
    readonly received_at?: string
    readonly is_current?: () => boolean
    readonly is_source_current?: (ref: SourceRef) => boolean
  }
}

export interface InteractionObservationResult {
  readonly ok: boolean
  readonly code: 'RECORDED' | 'ALREADY_RECORDED' | 'NOT_NOTABLE' | 'AUDIENCE_NOT_OWNER' | 'STORE_REFUSED'
  readonly diary_entry_id: string | null
  readonly sample_id: string | null
  /** Bounded status metadata only; no inbound text or owner/source identity is returned. */
  readonly persona_code?: string
  readonly persona_revision?: string | null
}

/** Where the aggregates are persisted: the host Domain facility, an injected store, or the explicit test memory store. */
export type StorageMode = 'domain' | 'memory' | 'injected'

export interface SamplesSummary {
  readonly pending: number
  readonly approved: number
  readonly revoked: number
}

/** R5 MyFish page status: revisions and bounded counts only — never memory bodies or OV content. */
export interface MyFishStatusView {
  readonly revision: string
  readonly identityRevision: string
  readonly storageMode: StorageMode
  readonly timeZone: string
  readonly personaRevision: string
  readonly personaRuleCount: number
  readonly diaryRevision: string
  readonly diaryEntries: number
  readonly diaryRemoved: number
  readonly diaryQuota: { readonly day_key: string; readonly appended: number }
  readonly samples: SamplesSummary
  /** P1 mood is off in this batch: the only truthful state is `disabled`. */
  readonly mood: 'disabled'
  readonly generatedAt: string
}

export interface PersonaHistoryEntry {
  readonly revision: string
  readonly kind: 'publish' | 'rollback' | 'invalidate'
  readonly at: string
  readonly ruleCount: number
}

/** One diary record as the owner page may see it: owner-private audience only, paged and bounded by the route. */
export interface DiaryAdminEntry {
  readonly entry_id: string
  readonly layer: 'entry' | 'week' | 'month'
  readonly event_start: string
  readonly event_end: string
  readonly text: string
  readonly audience: ContractAudience
  readonly uncertainty: 'verified' | 'qualified'
  readonly source_ref_ids: readonly string[]
  readonly parent_entry_ids: readonly string[]
  readonly created_at: string
  readonly day_key: string
  readonly distilled_to: 'entry' | 'week' | 'month'
  readonly removed: boolean
}

export interface DiaryAdminView {
  readonly revision: string
  readonly entries: readonly DiaryAdminEntry[]
  readonly quota: { readonly day_key: string; readonly appended: number }
  readonly limits: { readonly daily: number; readonly entry_code_points: number; readonly injection_tokens: number }
}

/** One expression sample in the owner review queue: the exact quote and its review binding, never a hidden source body. */
export interface ExpressionAdminSample {
  readonly sample_id: string
  readonly text: string
  readonly quote_sha256: string
  readonly review: 'pending' | 'approved' | 'rejected' | 'revoked'
  readonly review_revision: string
  readonly audience: ContractAudience
  readonly tags: readonly string[]
  readonly source_ref_id: string
  readonly source_generation: number
  readonly created_at: string
}

export interface SamplesAdminView {
  readonly summary: SamplesSummary
  readonly items: readonly ExpressionAdminSample[]
}

/** Derived-object deletion state the restore gate consults; counts, not bodies. */
export interface ForgetProgressView {
  readonly persona_revoked_sources: number
  readonly diary_removed_entries: number
  readonly expression_revoked_samples: number
}

/**
 * R5 read-only owner view over the core's own bounded state. Every method is audience-checked and bounded; the owner
 * page must never receive raw OV bodies, hidden session metadata or another audience's rows.
 */
export interface PersonaAdminView {
  readonly revision: string
  readonly rules: readonly RuleUnit[]
}

export interface MyFishAdminSurface {
  status(): Promise<MyFishStatusView>
  /** T01: the current onboarding profile (default `uninitialized` record before the first write). */
  profile(): Promise<OnboardingProfileRecord>
  persona(): Promise<PersonaAdminView>
  personaHistory(limit?: number): Promise<readonly PersonaHistoryEntry[]>
  diaryView(query: { audience: ContractAudience; limit?: number; offset?: number }): Promise<DiaryAdminView>
  samplesView(query?: { limit?: number; offset?: number }): Promise<SamplesAdminView>
  forgetProgress(): Promise<ForgetProgressView>
}

export interface PersonaSnapshot {
  readonly revision: string
  readonly personaRevision: string
  readonly diaryRevision: string
  readonly moodRevision: string
  readonly moodAsOf: string | null
  readonly diary: readonly DiaryEntry[]
  /** Dialogue-only item-level projection, allowing the host to refresh/fence items without parsing prompt prose. */
  readonly expressionSamples?: readonly { readonly sample_id: string; readonly text: string }[]
  readonly sections: readonly PromptSection[]
  /** Internal provenance only; never rendered into prompts, logs, or user-facing projections. */
  readonly personaSources: readonly PersonaSourceDependency[]
  /** R4: the mapped contract audience this snapshot was assembled for (runtime-validated, see `mapAudience`). */
  readonly audience: ContractAudience
}

/** A trusted, generation-bound source reference (接口契约 §9.2 SourceRef; myfish only ever consumes these). */
export interface SourceRef {
  readonly id: string
  readonly revision: string
  readonly generation: number
  readonly audience: ContractAudience
  readonly purpose: string
}

/** Minimal internal dependency metadata for already-published rules; source text never enters this projection. */
export interface PersonaSourceDependency {
  readonly ref: SourceRef
  readonly owner: string
  readonly policy_epoch: number
}

/** Behavior rules the background may learn — the narrow contract categories only (接口契约 §10.4). */
export interface RuleUnit {
  readonly rule_id: string
  readonly category: 'verbosity' | 'tone' | 'format' | 'interaction_preference'
  readonly instruction: string
  readonly evidence_refs: readonly SourceRef[]
}

export interface BehaviorCandidate {
  readonly schema_version: 1
  readonly candidate_id: string
  readonly base_revision: string
  readonly policy_revision: string
  readonly changes: readonly (
    | { readonly op: 'add'; readonly rule: RuleUnit }
    | { readonly op: 'replace'; readonly rule_id: string; readonly rule: RuleUnit }
    | { readonly op: 'remove'; readonly rule_id: string; readonly evidence_refs: readonly SourceRef[] }
  )[]
  readonly proposed_at: string
}

export interface DiaryCandidate {
  readonly schema_version: 1
  readonly candidate_id: string
  readonly base_revision: string
  readonly event_start: string
  readonly event_end: string
  readonly text_first_person: string
  readonly uncertainty: 'verified' | 'qualified'
  readonly source_refs: readonly SourceRef[]
  readonly audience: ContractAudience
  readonly parent_entry_ids: readonly string[]
  readonly layer: 'entry' | 'week' | 'month'
}

export interface ExpressionSample {
  readonly schema_version: 1
  readonly sample_id: string
  readonly source_ref: SourceRef
  readonly quote_start: number
  readonly quote_end: number
  readonly quote_sha256: string
  readonly text: string
  readonly tags: readonly string[]
  readonly audience: ContractAudience
  readonly review: 'pending' | 'approved' | 'rejected' | 'revoked'
  readonly review_revision: string
}

/**
 * R4 §10.1: one strongly-consistent aggregate per key. `update` compares the expected revision INSIDE the store with a
 * pure `mutate` (no I/O, no model, no cross-store side effects); a stale expectation is `STALE_REVISION`, never a
 * blind get-then-put. Values are JSON-serializable and immutable once written.
 */
export interface DomainRecord<V> {
  readonly revision: string
  readonly value: V
}

export type CasResult<V> =
  | { readonly ok: true; readonly record: DomainRecord<V> }
  | { readonly ok: false; readonly code: 'STALE_REVISION' }

export interface DomainStore {
  read<V>(key: string): Promise<DomainRecord<V> | undefined>
  /**
   * Optional construction-time synchronous read of the adapter's already-loaded local view. It never waits on async
   * hydration and is not part of the `read`/`update` contract; it exists only so a store owner can seed its in-memory
   * mirror before the first synchronous snapshot.
   */
  readSync?<V>(key: string): DomainRecord<V> | undefined
  update<V>(
    key: string,
    expectedRevision: string | undefined,
    mutate: (current: V | undefined) => V,
  ): Promise<CasResult<V>>
}

/** Bounded owner-facing Persona port (接口契约 §10; anchors are owner-only and never background-writable). */
export interface PersonaPort {
  activeRulesRecord(): Promise<{ revision: string; rules: readonly RuleUnit[] }>
  history(limit?: number): Promise<readonly { revision: string; kind: 'publish' | 'rollback' | 'invalidate'; at: string; ruleCount: number }[]>
  /** Trusted intake only: records a provenance-bound interaction/correction for later evidence checks. */
  recordEvidence(evidence: BehaviorEvidence, policy: BehaviorPolicyContext): Promise<{ ok: true } | { ok: false; code: string }>
  /** Validates the candidate against the current head and trusted same-owner/same-epoch evidence WITHOUT writing. */
  propose(candidate: BehaviorCandidate, policy: BehaviorPolicyContext): Promise<{ ok: true; candidateId: string; kind: 'normal' | 'correction' } | { ok: false; code: string }>
  /** CAS publish revalidates base, policy and all evidence/revocations inside the same record update. */
  publish(candidate: BehaviorCandidate, expectedRevision: string, policy: BehaviorPolicyContext): Promise<{ ok: true; revision: string } | { ok: false; code: string }>
  rollback(targetRevision: string, expectedRevision: string, options: { policyEpoch: number }): Promise<{ ok: true; revision: string } | { ok: false; code: string }>
  invalidateSources(sourceIds: readonly string[], generation: number): Promise<'done' | 'failed'>
}

export interface DiaryPort {
  append(candidate: DiaryCandidate): Promise<{ ok: true; entryId: string } | { ok: false; code: string }>
  distill(layer: 'week' | 'month', expectedRevision: string, now: string): Promise<{ ok: true; entryIds: readonly string[] } | { ok: false; code: string }>
  select(view: { audience: ContractAudience }, options?: { tokenBudget?: number }): readonly DiaryEntry[]
  invalidateSources(sourceIds: readonly string[], generation: number): Promise<'done' | 'failed'>
}

export interface ExpressionPort {
  /** Trusted intake only: proposes a sample from a real owner utterance; offsets are re-verified against source text. */
  propose(input: {
    sample: Pick<ExpressionSample, 'sample_id' | 'quote_start' | 'quote_end' | 'text' | 'tags' | 'audience'>
    source_ref: SourceRef
    source_event_id: string
    source_text: string
  }): Promise<{ ok: true; sampleId: string } | { ok: false; code: string }>
  approve(sampleId: string, command: { quoteSha256: string; reviewRevision: string; audience: ContractAudience; expiresAt: string }, auth: ManagementAuthContext): Promise<ManagementReceipt>
  revoke(sampleId: string, command: { expectedRevision: string; expiresAt: string }, auth: ManagementAuthContext): Promise<ManagementReceipt>
  select(view: { audience: ContractAudience }, options?: { max?: number }): readonly ExpressionSample[]
  inspectPending(): { ok: true; sample: ExpressionSample | null }
  inspect(sampleId: string): { ok: true; sample: ExpressionSample | null }
  invalidateSources(sourceIds: readonly string[], generation: number): Promise<'done' | 'failed'>
}

/** R4 §8.4: the trusted intake layer (SA Router) builds this from a verified owner private message — never from model output. */
export interface ManagementAuthContext {
  readonly actor: 'owner'
  readonly audience: ContractAudience
  readonly sourceEventRef: string
  readonly policyEpoch: number
  readonly at: string
}

export interface ManagementReceipt {
  readonly command_id: string
  readonly source_event_ref: string
  readonly verified_actor_ref: string
  readonly operation: string
  readonly object_id: string | null
  readonly before_revision: string | null
  readonly after_revision: string | null
  readonly policy_epoch: number
  readonly disposition: 'accepted' | 'rejected'
  readonly code?: string
}

/** Trusted, provenance-bound evidence the Persona learner may count (真实互动/纠正; never model-filled). */
export interface BehaviorEvidence {
  readonly ref: SourceRef
  readonly kind: 'interaction' | 'correction'
  /** The trusted instant of the interaction; the natural day must be derivable from it, never pre-fabricated. */
  readonly at: string
  /** Natural day (deployment timezone) the interaction happened on; cross-day proof uses these. */
  readonly day: string
  /** Independence key: same key = same source event family, never counted twice. */
  readonly independent_key: string
  readonly owner: string
  readonly policy_epoch: number
  readonly policy_revision: string
  /** Present only for the fixed code-mapped learner; it must match the candidate's stable rule id. */
  readonly behavior_id?: string
}

export interface BehaviorPolicyContext {
  readonly enabled: boolean
  readonly ownerId: string
  readonly policyEpoch: number
  readonly isCurrent?: () => boolean
  readonly isSourceCurrent?: (ref: SourceRef) => boolean
}
