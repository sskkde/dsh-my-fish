import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { BehaviorCandidate, BehaviorEvidence, BehaviorPolicyContext, CasResult, DomainRecord, DomainStore, PersonaPort, PersonaSourceDependency, RuleUnit, SourceRef } from '../ports.js'
import { behaviorIntentById, behaviorPolicyRevision, changedUnitsOf, checkEvidence, dayKeyInTz, isSourceRef, mapBehaviorIntent, quotaRatioOf, validateBehaviorCandidate } from './model.js'

/**
 * Domain/KV single-record CAS stores (接口契约 §10.1/§12.1). `MemoryDomainStore` serves tests; `FileDomainStore` is the
 * durable implementation the isolated host mounts (atomic tmp+rename per update, pure `mutate` inside the CAS window).
 */
class MemoryDomainStore implements DomainStore {
  readonly #records = new Map<string, DomainRecord<unknown>>()
  readonly #chains = new Map<string, Promise<void>>()

  async read<V>(key: string): Promise<DomainRecord<V> | undefined> {
    await this.#chains.get(key)
    return this.#records.get(key) as DomainRecord<V> | undefined
  }

  /** Construction-time synchronous read from the in-process map (no await chain). */
  readSync<V>(key: string): DomainRecord<V> | undefined {
    return this.#records.get(key) as DomainRecord<V> | undefined
  }

  async update<V>(key: string, expectedRevision: string | undefined, mutate: (current: V | undefined) => V): Promise<CasResult<V>> {
    const previous = this.#chains.get(key) ?? Promise.resolve()
    let release!: () => void
    const chain = new Promise<void>((resolve) => { release = resolve })
    this.#chains.set(key, previous.then(() => chain))
    await previous
    try {
      const current = this.#records.get(key) as DomainRecord<V> | undefined
      // Exact CAS: the expectation must match the durable state precisely — `undefined` expects the FIRST write only.
      if (current !== undefined && current.revision !== expectedRevision) return { ok: false, code: 'STALE_REVISION' }
      if (current === undefined && expectedRevision !== undefined) return { ok: false, code: 'STALE_REVISION' }
      const value = mutate(current?.value)
      const record: DomainRecord<V> = { revision: revisionOf(key, current?.revision, value), value }
      this.#records.set(key, record)
      return { ok: true, record }
    } finally {
      release()
    }
  }
}

class FileDomainStore implements DomainStore {
  readonly #dir: string
  readonly #chains = new Map<string, Promise<void>>()

  constructor(dir: string) {
    this.#dir = dir
  }

  #path(key: string): string {
    if (!/^[A-Za-z0-9._:-]+$/u.test(key)) throw new Error('DOMAIN_KEY_INVALID')
    return join(this.#dir, `${key}.json`)
  }

  async read<V>(key: string): Promise<DomainRecord<V> | undefined> {
    await this.#chains.get(key)
    try {
      const raw = JSON.parse(readFileSync(this.#path(key), 'utf8')) as DomainRecord<V>
      if (typeof raw?.revision !== 'string' || raw.value === undefined) return undefined
      return raw
    } catch {
      return undefined
    }
  }

  /** Construction-time synchronous JSON read; missing, unparseable or malformed records fail closed as undefined. */
  readSync<V>(key: string): DomainRecord<V> | undefined {
    try {
      const raw = JSON.parse(readFileSync(this.#path(key), 'utf8')) as DomainRecord<V>
      if (typeof raw?.revision !== 'string' || raw.value === undefined) return undefined
      return raw
    } catch {
      return undefined
    }
  }

  async update<V>(key: string, expectedRevision: string | undefined, mutate: (current: V | undefined) => V): Promise<CasResult<V>> {
    const previous = this.#chains.get(key) ?? Promise.resolve()
    let release!: () => void
    const chain = new Promise<void>((resolve) => { release = resolve })
    this.#chains.set(key, previous.then(() => chain))
    await previous
    const path = this.#path(key)
    try {
      let current: DomainRecord<V> | undefined
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as DomainRecord<V>
        if (typeof raw?.revision === 'string' && raw.value !== undefined) current = raw
      } catch { /* first write creates the record */ }
      // Exact CAS: the expectation must match the durable state precisely — `undefined` expects the FIRST write only.
      if (current !== undefined && current.revision !== expectedRevision) return { ok: false, code: 'STALE_REVISION' }
      if (current === undefined && expectedRevision !== undefined) return { ok: false, code: 'STALE_REVISION' }
      const value = mutate(current?.value)
      const record: DomainRecord<V> = { revision: revisionOf(key, current?.revision, value), value }
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 })
      renameSync(tmp, path)
      return { ok: true, record }
    } finally {
      release()
    }
  }
}

function revisionOf(key: string, previous: string | undefined, value: unknown): string {
  return createHash('sha256').update(JSON.stringify([key, previous ?? null, value]), 'utf8').digest('hex').slice(0, 24)
}

/** Creates the in-memory CAS store (tests only — no durability claims). */
export function createMemoryDomainStore(): DomainStore {
  return new MemoryDomainStore()
}

/** Creates the durable file-backed CAS store under an isolated directory (atomic tmp+rename per update). */
export function createFileDomainStore(dir: string): DomainStore {
  return new FileDomainStore(dir)
}

const HISTORY_MAX = 50
const EVIDENCE_MAX = 4096

interface PersonaRecord {
  schema_version: 1
  head_revision: string
  rules: RuleUnit[]
  /** Immutable bounded revision history; each entry is a full rule-set snapshot with provenance. */
  history: PersonaRevision[]
  /** Daily publish quota and the active head share ONE record (接口契约 §10.2). */
  quota: { day_key: string; published: number }
  /** Trusted evidence ledger (provenance-bound; written only through the trusted intake, never by the model). */
  evidence: BehaviorEvidence[]
  /** Sources revoked through this generation: their evidence never counts again (rollback cannot revive them). */
  revokedSources: Record<string, number>
}

interface PersonaRevision {
  revision: string
  kind: 'publish' | 'rollback' | 'invalidate'
  base_revision: string | null
  rollback_target: string | null
  rules: RuleUnit[]
  candidate_id: string | null
  day_key: string
  at: string
}

const KEY = 'persona-head'
const INITIAL: PersonaRecord = {
  schema_version: 1,
  head_revision: 'persona-empty-v1',
  rules: [],
  history: [],
  quota: { day_key: '', published: 0 },
  evidence: [],
  revokedSources: {},
}

function policyError(policy: BehaviorPolicyContext): string | null {
  if (policy.enabled !== true) return 'PERSONA_POLICY_DISABLED'
  if (typeof policy.ownerId !== 'string' || policy.ownerId.trim() === '') return 'PERSONA_OWNER_UNBOUND'
  if (!Number.isSafeInteger(policy.policyEpoch) || policy.policyEpoch < 0) return 'PERSONA_POLICY_EPOCH_INVALID'
  if (policy.isCurrent !== undefined && policy.isCurrent() !== true) return 'PERSONA_POLICY_STALE'
  return null
}

function sourceIsCurrent(policy: BehaviorPolicyContext, ref: SourceRef): boolean {
  return policy.isSourceCurrent === undefined || policy.isSourceCurrent(ref) === true
}

function sameSourceRef(left: SourceRef, right: SourceRef): boolean {
  return left.id === right.id && left.revision === right.revision && left.generation === right.generation
    && left.audience === right.audience && left.purpose === right.purpose
}

function citedRefs(candidate: BehaviorCandidate): SourceRef[] {
  return candidate.changes.flatMap((change) => change.op === 'remove'
    ? [...change.evidence_refs]
    : [...change.rule.evidence_refs])
}

function validateCandidateEvidence(
  record: PersonaRecord,
  candidate: BehaviorCandidate,
  policy: BehaviorPolicyContext,
  timeZone: string,
): { ok: true; kind: 'normal' | 'correction' } | { ok: false; code: string } {
  const policyFailure = policyError(policy)
  if (policyFailure !== null) return { ok: false, code: policyFailure }
  if (candidate.base_revision !== record.head_revision) return { ok: false, code: 'BASE_REVISION_STALE' }
  const currentPolicyRevision = behaviorPolicyRevision(policy.ownerId, policy.policyEpoch)
  if (candidate.policy_revision !== currentPolicyRevision) return { ok: false, code: 'POLICY_REVISION_STALE' }
  const refs = citedRefs(candidate)
  if (refs.length === 0) return { ok: false, code: 'EVIDENCE_EMPTY' }
  const ids = refs.map((ref) => ref.id)
  if (new Set(ids).size !== ids.length) return { ok: false, code: 'EVIDENCE_DUPLICATE_REF' }
  const evidence: BehaviorEvidence[] = []
  for (const ref of refs) {
    if (!isSourceRef(ref) || ref.audience !== 'owner_private') return { ok: false, code: 'EVIDENCE_REF_INVALID' }
    const known = record.evidence.find((item) => item.ref.id === ref.id)
    if (known === undefined) return { ok: false, code: 'EVIDENCE_REF_UNKNOWN' }
    if (!sameSourceRef(known.ref, ref)) return { ok: false, code: 'EVIDENCE_REF_MISMATCH' }
    if (record.revokedSources[known.ref.id] !== undefined) return { ok: false, code: 'EVIDENCE_SOURCE_REVOKED' }
    if (known.owner !== policy.ownerId) return { ok: false, code: 'EVIDENCE_OWNER_MISMATCH' }
    if (known.policy_epoch !== policy.policyEpoch || known.policy_revision !== currentPolicyRevision) return { ok: false, code: 'EVIDENCE_POLICY_STALE' }
    if (!sourceIsCurrent(policy, known.ref)) return { ok: false, code: 'EVIDENCE_SOURCE_STALE' }
    evidence.push(known)
  }
  const behaviorIds = new Set(evidence.map((item) => item.behavior_id).filter((id): id is string => id !== undefined))
  if (behaviorIds.size > 0) {
    if (behaviorIds.size !== 1 || evidence.some((item) => item.behavior_id === undefined)) return { ok: false, code: 'EVIDENCE_INTENT_MISMATCH' }
    const intentId = [...behaviorIds][0]!
    const intent = behaviorIntentById(intentId)
    if (intent === null) return { ok: false, code: 'EVIDENCE_INTENT_UNKNOWN' }
    for (const change of candidate.changes) {
      if (change.op === 'remove') {
        if (change.rule_id !== intent.id) return { ok: false, code: 'EVIDENCE_INTENT_MISMATCH' }
      } else if (change.rule.rule_id !== intent.id || change.rule.category !== intent.category || change.rule.instruction !== intent.instruction) {
        return { ok: false, code: 'EVIDENCE_INTENT_MISMATCH' }
      }
    }
  }
  const correction = evidence.length > 0 && evidence.every((item) => item.kind === 'correction')
  const check = checkEvidence(correction ? 'correction' : 'normal', evidence, timeZone)
  if (!check.ok) return { ok: false, code: check.code }
  return { ok: true, kind: correction ? 'correction' : 'normal' }
}

/**
 * Persona behavior versions: propose → publish (CAS + daily quota + evidence gate) → rollback (a NEW head rebuilt from
 * the target without revoked sources). Identity/anchors are NOT reachable here — the background only touches narrow
 * behavior rules (R4 详案 §8.1).
 */
export class PersonaStore implements PersonaPort {
  readonly #store: DomainStore
  readonly #timeZone: string
  readonly #now: () => string
  /** In-memory mirror for synchronous snapshot reads (single-writer process; empty until hydrated). */
  #mirror: { value: PersonaRecord; revision: string } | undefined

  constructor(store: DomainStore, options: { timeZone?: string; now?: () => string } = {}) {
    this.#store = store
    this.#timeZone = options.timeZone ?? 'Asia/Shanghai'
    this.#now = options.now ?? (() => new Date().toISOString())
    void this.hydrate()
  }

  async activeRulesRecord(): Promise<{ revision: string; rules: readonly RuleUnit[] }> {
    const record = await this.#store.read<PersonaRecord>(KEY)
    return { revision: record?.value.head_revision ?? INITIAL.head_revision, rules: Object.freeze([...(record?.value.rules ?? [])]) }
  }

  async history(limit?: number): Promise<readonly { revision: string; kind: 'publish' | 'rollback' | 'invalidate'; at: string; ruleCount: number }[]> {
    const record = await this.#store.read<PersonaRecord>(KEY)
    const history = (record?.value.history ?? []).map((item) => ({ revision: item.revision, kind: item.kind, at: item.at, ruleCount: item.rules.length }))
    return Object.freeze(limit === undefined ? history : history.slice(-limit))
  }

  async recordEvidence(evidence: BehaviorEvidence, policy: BehaviorPolicyContext): Promise<{ ok: true } | { ok: false; code: string }> {
    const denied = policyError(policy)
    if (denied !== null) return { ok: false, code: denied }
    if (typeof evidence.at !== 'string' || Number.isNaN(new Date(evidence.at).getTime())) return { ok: false, code: 'EVIDENCE_TIME_INVALID' }
    if (dayKeyInTz(evidence.at, this.#timeZone) !== evidence.day) return { ok: false, code: 'EVIDENCE_DAY_MISMATCH' }
    if (typeof evidence.owner !== 'string' || evidence.owner.length === 0) return { ok: false, code: 'EVIDENCE_OWNER_MISSING' }
    if (evidence.owner !== policy.ownerId || evidence.policy_epoch !== policy.policyEpoch
      || evidence.policy_revision !== behaviorPolicyRevision(policy.ownerId, policy.policyEpoch)) return { ok: false, code: 'EVIDENCE_POLICY_STALE' }
    if (!isSourceRef(evidence.ref) || evidence.ref.audience !== 'owner_private'
      || !Number.isSafeInteger(evidence.ref.generation) || evidence.ref.generation < 0) return { ok: false, code: 'EVIDENCE_REF_INVALID' }
    if (typeof evidence.independent_key !== 'string' || evidence.independent_key === '') return { ok: false, code: 'EVIDENCE_INDEPENDENCE_KEY_MISSING' }
    const current = await this.#store.read<PersonaRecord>(KEY)
    const value: PersonaRecord = current?.value ?? INITIAL
    if (value.evidence.length >= EVIDENCE_MAX) return { ok: false, code: 'EVIDENCE_LEDGER_FULL' }
    if (value.evidence.some((item) => item.ref.id === evidence.ref.id)) return { ok: false, code: 'EVIDENCE_DUPLICATE' }
    if (value.evidence.some((item) => item.independent_key === evidence.independent_key)) return { ok: false, code: 'EVIDENCE_DUPLICATE_SOURCE_EVENT' }
    if (value.revokedSources[evidence.ref.id] !== undefined) return { ok: false, code: 'EVIDENCE_SOURCE_REVOKED' }
    const result = await this.#store.update<PersonaRecord>(KEY, current?.revision, (prev) => {
      const policyFailure = policyError(policy)
      if (policyFailure !== null) throw new Error(policyFailure)
      if (!sourceIsCurrent(policy, evidence.ref)) throw new Error('EVIDENCE_SOURCE_STALE')
      const base = prev ?? value
      if (base.evidence.some((item) => item.ref.id === evidence.ref.id)) throw new Error('EVIDENCE_DUPLICATE')
      if (base.evidence.some((item) => item.independent_key === evidence.independent_key)) throw new Error('EVIDENCE_DUPLICATE_SOURCE_EVENT')
      if (base.revokedSources[evidence.ref.id] !== undefined) throw new Error('EVIDENCE_SOURCE_REVOKED')
      if (base.evidence.length >= EVIDENCE_MAX) throw new Error('EVIDENCE_LEDGER_FULL')
      return { ...base, evidence: [...base.evidence, evidence] }
    }).catch((error: unknown) => (error instanceof Error && /^(EVIDENCE_|PERSONA_POLICY_STALE)/u.test(error.message)
      ? { ok: false as const, code: error.message } : Promise.reject(error)))
    if (!result.ok) return { ok: false, code: result.code }
    this.#mirror = { value: result.record.value, revision: result.record.revision }
    return { ok: true }
  }

  /** Validates the candidate against the current head, trusted owner policy and exact source records WITHOUT writing. */
  async propose(candidate: BehaviorCandidate, policy: BehaviorPolicyContext): Promise<{ ok: true; candidateId: string; kind: 'normal' | 'correction' } | { ok: false; code: string }> {
    const validated = validateBehaviorCandidate(candidate)
    if (!validated.ok) return { ok: false, code: validated.code }
    const record = await this.#store.read<PersonaRecord>(KEY)
    const value: PersonaRecord = record?.value ?? INITIAL
    const check = validateCandidateEvidence(value, validated.candidate, policy, this.#timeZone)
    if (!check.ok) return check
    return { ok: true, candidateId: validated.candidate.candidate_id, kind: check.kind }
  }

  /** CAS publish: base, policy, source records, revocations, daily quota and ratio share one aggregate update. */
  async publish(candidate: BehaviorCandidate, expectedRevision: string, policy: BehaviorPolicyContext): Promise<{ ok: true; revision: string } | { ok: false; code: string }> {
    const validated = validateBehaviorCandidate(candidate)
    if (!validated.ok) return { ok: false, code: validated.code }
    if (validated.candidate.changes.length !== 1) return { ok: false, code: 'QUOTA_UNITS_EXCEEDED' }
    if (validated.candidate.base_revision !== expectedRevision) return { ok: false, code: 'CANDIDATE_BASE_REVISION_MISMATCH' }
    const denied = policyError(policy)
    if (denied !== null) return { ok: false, code: denied }
    const at = this.#now()
    const day = dayKeyInTz(at, this.#timeZone)
    const probe = await this.#store.read<PersonaRecord>(KEY)
    if ((probe?.value.head_revision ?? INITIAL.head_revision) !== expectedRevision) return { ok: false, code: 'STALE_REVISION' }
    const result = await this.#store.update<PersonaRecord>(KEY, probe?.revision, (prev) => {
      const base = prev ?? INITIAL
      if (base.head_revision !== expectedRevision) throw new Error('STALE_REVISION')
      const evidence = validateCandidateEvidence(base, validated.candidate, policy, this.#timeZone)
      if (!evidence.ok) throw new Error(evidence.code)
      if (base.quota.day_key === day && base.quota.published >= 1) throw new Error('QUOTA_DAY_EXHAUSTED')
      const ratio = quotaRatioOf(changedUnitsOf(validated.candidate), base.rules.length)
      if (ratio > 0.1 + Number.EPSILON) throw new Error('QUOTA_RATIO_EXCEEDED')
      const rules = applyChanges(base.rules, validated.candidate)
      const revision = revisionOf(KEY, base.head_revision, rules)
      const entry: PersonaRevision = {
        revision, kind: 'publish', base_revision: base.head_revision, rollback_target: null, rules,
        candidate_id: validated.candidate.candidate_id, day_key: day, at,
      }
      return {
        ...base,
        head_revision: revision,
        rules,
        history: [...base.history, entry].slice(-HISTORY_MAX),
        quota: base.quota.day_key === day ? { day_key: day, published: base.quota.published + 1 } : { day_key: day, published: 1 },
      }
    }).catch((error: unknown) => (error instanceof Error
      && /^(QUOTA|STALE_REVISION|CANDIDATE_|BASE_|POLICY_|PERSONA_|EVIDENCE_)/u.test(error.message)
      ? { ok: false as const, code: error.message } : Promise.reject(error)))
    if (!result.ok) return { ok: false, code: result.code }
    this.#mirror = { value: result.record.value, revision: result.record.revision }
    return { ok: true, revision: result.record.value.head_revision }
  }

  /**
   * Deterministic owner-preference intake. Only exact allowlisted ordinary phrases become fixed code-owned rules;
   * source text is never persisted in Persona evidence or candidate prompts. Corrections are intentionally not inferred.
   */
  async learnFromInteraction(input: {
    readonly text: string
    readonly source_ref: SourceRef
    readonly source_event_id: string
    readonly at: string
    readonly policy: BehaviorPolicyContext
  }): Promise<{ readonly code: string; readonly revision: string | null }> {
    const denied = policyError(input.policy)
    if (denied !== null) return { code: denied, revision: null }
    if (typeof input.source_event_id !== 'string' || input.source_event_id === '' || !isSourceRef(input.source_ref)
      || input.source_ref.audience !== 'owner_private' || input.source_ref.id === '' || input.source_ref.revision === ''
      || input.source_ref.id !== input.source_ref.revision
      || !Number.isSafeInteger(input.source_ref.generation) || input.source_ref.generation < 0) {
      return { code: 'PERSONA_SOURCE_UNTRUSTED', revision: null }
    }
    const intent = mapBehaviorIntent(input.text)
    if (intent === null) return { code: 'PERSONA_NO_MATCH', revision: null }
    if (Number.isNaN(new Date(input.at).getTime())) return { code: 'EVIDENCE_TIME_INVALID', revision: null }
    const policyRevision = behaviorPolicyRevision(input.policy.ownerId, input.policy.policyEpoch)
    const evidence: BehaviorEvidence = {
      ref: input.source_ref,
      kind: 'interaction',
      at: input.at,
      day: dayKeyInTz(input.at, this.#timeZone),
      independent_key: input.source_ref.revision,
      owner: input.policy.ownerId,
      policy_epoch: input.policy.policyEpoch,
      policy_revision: policyRevision,
      behavior_id: intent.id,
    }
    const recorded = await this.recordEvidence(evidence, input.policy)
    if (!recorded.ok) return { code: recorded.code, revision: null }

    const current = await this.#store.read<PersonaRecord>(KEY)
    const value: PersonaRecord = current?.value ?? INITIAL
    const pool = value.evidence.filter((item) => item.kind === 'interaction' && item.behavior_id === intent.id
      && item.owner === input.policy.ownerId && item.policy_epoch === input.policy.policyEpoch
      && item.policy_revision === policyRevision && item.ref.audience === 'owner_private'
      && value.revokedSources[item.ref.id] === undefined && sourceIsCurrent(input.policy, item.ref))
    if (pool.length < 3) return { code: 'EVIDENCE_INSUFFICIENT_INTERACTIONS', revision: value.head_revision }
    const evidenceSet: BehaviorEvidence[] = pool.slice(0, 3)
    const check = checkEvidence('normal', evidenceSet, this.#timeZone)
    if (!check.ok) return { code: check.code, revision: value.head_revision }

    const latest = await this.#store.read<PersonaRecord>(KEY)
    const latestValue: PersonaRecord = latest?.value ?? INITIAL
    const head = { revision: latestValue.head_revision, rules: latestValue.rules }
    const existing = head.rules.find((rule) => rule.rule_id === intent.id)
    const existingUsesCurrentEvidence = existing !== undefined && existing.evidence_refs.length > 0
      && existing.evidence_refs.every((ref) => {
        const known = latestValue.evidence.find((item) => item.ref.id === ref.id)
        return known !== undefined && sameSourceRef(known.ref, ref) && known.owner === input.policy.ownerId
          && known.policy_epoch === input.policy.policyEpoch && known.policy_revision === policyRevision
          && latestValue.revokedSources[ref.id] === undefined
      })
    if (existingUsesCurrentEvidence && existing?.category === intent.category && existing.instruction === intent.instruction) {
      return { code: 'PERSONA_RULE_ALREADY_ACTIVE', revision: head.revision }
    }
    const rule: RuleUnit = { rule_id: intent.id, category: intent.category, instruction: intent.instruction, evidence_refs: evidenceSet.map((item) => item.ref) }
    const candidate: BehaviorCandidate = {
      schema_version: 1,
      candidate_id: `behavior-${createHash('sha256').update(JSON.stringify([intent.id, head.revision, evidenceSet.map((item) => item.ref.id), policyRevision]), 'utf8').digest('hex').slice(0, 20)}`,
      base_revision: head.revision,
      policy_revision: policyRevision,
      changes: [existing === undefined ? { op: 'add', rule } : { op: 'replace', rule_id: intent.id, rule }],
      proposed_at: input.at,
    }
    const proposal = await this.propose(candidate, input.policy)
    if (!proposal.ok) return { code: proposal.code, revision: head.revision }
    const published = await this.publish(candidate, head.revision, input.policy)
    return published.ok
      ? { code: 'PERSONA_PUBLISHED', revision: published.revision }
      : { code: published.code, revision: head.revision }
  }

  /** Rollback creates a NEW head rebuilt from the target rule set minus any rule citing a revoked source. */
  async rollback(targetRevision: string, expectedRevision: string, options: { policyEpoch: number }): Promise<{ ok: true; revision: string } | { ok: false; code: string }> {
    void options
    const at = this.#now()
    const day = dayKeyInTz(at, this.#timeZone)
    const current = await this.#store.read<PersonaRecord>(KEY)
    if ((current?.value.head_revision ?? INITIAL.head_revision) !== expectedRevision) return { ok: false, code: 'STALE_REVISION' }
    const result = await this.#store.update<PersonaRecord>(KEY, current?.revision, (prev) => {
      const base = prev ?? INITIAL
      if (base.head_revision !== expectedRevision) throw new Error('STALE_REVISION')
      if (base.quota.day_key === day && base.quota.published >= 1) throw new Error('QUOTA_DAY_EXHAUSTED')
      // The initial empty head is a valid rollback target (back to "no learned rules").
      const target = targetRevision === INITIAL.head_revision
        ? { revision: INITIAL.head_revision, rules: [] as RuleUnit[] }
        : base.history.find((item) => item.revision === targetRevision)
      if (target === undefined) throw new Error('ROLLBACK_TARGET_UNKNOWN')
      const rules = target.rules.filter((rule) => rule.evidence_refs.every((ref) => base.revokedSources[ref.id] === undefined))
      if (rules.length !== target.rules.length) throw new Error('ROLLBACK_SOURCES_REVOKED')
      const revision = revisionOf(KEY, base.head_revision, rules)
      const entry: PersonaRevision = { revision, kind: 'rollback', base_revision: base.head_revision, rollback_target: targetRevision, rules, candidate_id: null, day_key: day, at }
      return {
        ...base,
        head_revision: revision,
        rules,
        history: [...base.history, entry].slice(-HISTORY_MAX),
        quota: base.quota.day_key === day ? { day_key: day, published: base.quota.published + 1 } : { day_key: day, published: 1 },
      }
    }).catch((error: unknown) => (error instanceof Error && /^(QUOTA|ROLLBACK|STALE_REVISION)/u.test(error.message) ? { ok: false as const, code: error.message } : Promise.reject(error)))
    if (!result.ok) return { ok: false, code: result.code }
    this.#mirror = { value: result.record.value, revision: result.record.revision }
    return { ok: true, revision: result.record.value.head_revision }
  }

  async invalidateSources(sourceIds: readonly string[], generation: number): Promise<'done' | 'failed'> {
    const current = await this.#store.read<PersonaRecord>(KEY)
    const at = this.#now()
    const day = dayKeyInTz(at, this.#timeZone)
    const result = await this.#store.update<PersonaRecord>(KEY, current?.revision, (prev) => {
      const base = prev ?? INITIAL
      const revoked = { ...base.revokedSources }
      for (const id of sourceIds) {
        const known = revoked[id]
        if (known === undefined || generation > known) revoked[id] = generation
      }
      // Rule removal and a new active head are atomic; cached roles observe the changed persona revision next turn.
      const rules = base.rules.filter((rule) => rule.evidence_refs.every((ref) => revoked[ref.id] === undefined))
      if (rules.length === base.rules.length) return { ...base, revokedSources: revoked }
      const revision = revisionOf(KEY, base.head_revision, rules)
      const entry: PersonaRevision = {
        revision, kind: 'invalidate', base_revision: base.head_revision, rollback_target: null, rules,
        candidate_id: null, day_key: day, at,
      }
      return { ...base, head_revision: revision, rules, history: [...base.history, entry].slice(-HISTORY_MAX), revokedSources: revoked }
    })
    if (result.ok) this.#mirror = { value: result.record.value, revision: result.record.revision }
    return result.ok ? 'done' : 'failed'
  }

  /** Deletion-state introspection for the restore gate (revoked sources can never be resurrected by a backup). */
  revokedSourceCount(): number {
    return Object.keys(this.#mirror?.value.revokedSources ?? {}).length
  }

  /** Synchronous active rules for snapshots; legacy/stale provenance is omitted fail-closed. */
  activeRulesSync(): { revision: string; rules: readonly RuleUnit[] } {
    const value = this.#mirror?.value
    const rules = (value?.rules ?? []).filter((rule) => rule.evidence_refs.length > 0 && rule.evidence_refs.every((ref) => {
      const evidence = value?.evidence.find((item) => item.ref.id === ref.id)
      return evidence !== undefined && isSourceRef(ref) && isSourceRef(evidence.ref) && sameSourceRef(evidence.ref, ref)
        && typeof evidence.owner === 'string' && evidence.owner !== ''
        && Number.isSafeInteger(evidence.policy_epoch) && evidence.policy_epoch >= 0
        && evidence.policy_revision === behaviorPolicyRevision(evidence.owner, evidence.policy_epoch)
        && value?.revokedSources[ref.id] === undefined
    }))
    const revision = value === undefined ? INITIAL.head_revision
      : rules.length === value.rules.length ? value.head_revision : revisionOf(KEY, value.head_revision, rules)
    return { revision, rules: Object.freeze([...rules]) }
  }

  /** Source references of the active Persona projection for Router revocation/session-generation fencing. */
  activeSourceDependenciesSync(): readonly PersonaSourceDependency[] {
    const value = this.#mirror?.value
    if (value === undefined) return Object.freeze([])
    const active = this.activeRulesSync().rules
    const dependencies = new Map<string, PersonaSourceDependency>()
    for (const rule of active) for (const ref of rule.evidence_refs) {
      const evidence = value.evidence.find((item) => item.ref.id === ref.id)
      if (evidence !== undefined) dependencies.set(ref.id, Object.freeze({ ref, owner: evidence.owner, policy_epoch: evidence.policy_epoch }))
    }
    return Object.freeze([...dependencies.values()])
  }

  /** Hydrates the mirror from the durable store (called by the core on construction). */
  async hydrate(): Promise<void> {
    const record = await this.#store.read<PersonaRecord>(KEY)
    if (this.#mirror === undefined && record !== undefined) this.#mirror = { value: record.value, revision: record.revision }
  }
}

function applyChanges(rules: readonly RuleUnit[], candidate: BehaviorCandidate): RuleUnit[] {
  let next = [...rules]
  for (const change of candidate.changes) {
    if (change.op === 'add') next = [...next.filter((rule) => rule.rule_id !== change.rule.rule_id), change.rule]
    else if (change.op === 'replace') next = next.map((rule) => rule.rule_id === change.rule_id ? change.rule : rule)
    else next = next.filter((rule) => rule.rule_id !== change.rule_id)
  }
  return next.slice(-32)
}
