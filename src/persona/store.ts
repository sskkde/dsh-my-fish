import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { BehaviorCandidate, BehaviorEvidence, CasResult, DomainRecord, DomainStore, PersonaPort, RuleUnit } from '../ports.js'
import { changedUnitsOf, checkEvidence, dayKeyInTz, quotaRatioOf, validateBehaviorCandidate } from './model.js'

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
  kind: 'publish' | 'rollback'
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

  async history(limit?: number): Promise<readonly { revision: string; kind: 'publish' | 'rollback'; at: string; ruleCount: number }[]> {
    const record = await this.#store.read<PersonaRecord>(KEY)
    const history = (record?.value.history ?? []).map((item) => ({ revision: item.revision, kind: item.kind, at: item.at, ruleCount: item.rules.length }))
    return Object.freeze(limit === undefined ? history : history.slice(-limit))
  }

  async recordEvidence(evidence: BehaviorEvidence): Promise<{ ok: true } | { ok: false; code: string }> {
    if (typeof evidence.at !== 'string' || Number.isNaN(new Date(evidence.at).getTime())) return { ok: false, code: 'EVIDENCE_TIME_INVALID' }
    if (dayKeyInTz(evidence.at, this.#timeZone) !== evidence.day) return { ok: false, code: 'EVIDENCE_DAY_MISMATCH' }
    if (typeof evidence.owner !== 'string' || evidence.owner.length === 0) return { ok: false, code: 'EVIDENCE_OWNER_MISSING' }
    const current = await this.#store.read<PersonaRecord>(KEY)
    const value: PersonaRecord = current?.value ?? INITIAL
    if (value.evidence.length >= EVIDENCE_MAX) return { ok: false, code: 'EVIDENCE_LEDGER_FULL' }
    if (value.evidence.some((item) => item.ref.id === evidence.ref.id)) return { ok: false, code: 'EVIDENCE_DUPLICATE' }
    const result = await this.#store.update<PersonaRecord>(KEY, current?.revision, (prev) => {
      const base = prev ?? value
      return { ...base, evidence: [...base.evidence, evidence] }
    })
    if (!result.ok) return { ok: false, code: result.code }
    this.#mirror = { value: result.record.value, revision: result.record.revision }
    return { ok: true }
  }

  /** Validates the candidate against the current head and the trusted evidence ledger WITHOUT writing. */
  async propose(candidate: BehaviorCandidate, options: { policyEpoch: number }): Promise<{ ok: true; candidateId: string; kind: 'normal' | 'correction' } | { ok: false; code: string }> {
    void options
    const validated = validateBehaviorCandidate(candidate)
    if (!validated.ok) return { ok: false, code: validated.code }
    const record = await this.#store.read<PersonaRecord>(KEY)
    const value: PersonaRecord = record?.value ?? INITIAL
    if (candidate.base_revision !== value.head_revision) return { ok: false, code: 'BASE_REVISION_STALE' }
    const cited = new Set(candidate.changes.flatMap((change) => change.op === 'remove' ? change.evidence_refs.map((ref) => ref.id) : change.rule.evidence_refs.map((ref) => ref.id)))
    if (cited.size === 0) return { ok: false, code: 'EVIDENCE_EMPTY' }
    for (const id of cited) {
      const known = value.evidence.find((item) => item.ref.id === id)
      if (known === undefined) return { ok: false, code: 'EVIDENCE_REF_UNKNOWN' }
      if (value.revokedSources[known.ref.id] !== undefined) return { ok: false, code: 'EVIDENCE_SOURCE_REVOKED' }
    }
    const citedEvidence = value.evidence.filter((item) => cited.has(item.ref.id))
    const correction = citedEvidence.length > 0 && citedEvidence.every((item) => item.kind === 'correction')
    const check = checkEvidence(correction ? 'correction' : 'normal', citedEvidence, this.#timeZone)
    if (!check.ok) return { ok: false, code: check.code }
    return { ok: true, candidateId: candidate.candidate_id, kind: correction ? 'correction' : 'normal' }
  }

  /** CAS publish: applies the candidate's single change to the head under the Q18 daily quota (≤1 publish/day, ≤1 unit). */
  async publish(candidate: BehaviorCandidate, expectedRevision: string, options: { policyEpoch: number }): Promise<{ ok: true; revision: string } | { ok: false; code: string }> {
    void options
    const validated = validateBehaviorCandidate(candidate)
    if (!validated.ok) return { ok: false, code: validated.code }
    if (validated.candidate.changes.length !== 1) return { ok: false, code: 'QUOTA_UNITS_EXCEEDED' }
    const at = this.#now()
    const day = dayKeyInTz(at, this.#timeZone)
    // Read current head + quota inside ONE CAS attempt; the pure mutate re-checks everything against the latest state.
    const probe = await this.#store.read<PersonaRecord>(KEY)
    if ((probe?.value.head_revision ?? INITIAL.head_revision) !== expectedRevision) return { ok: false, code: 'STALE_REVISION' }
    const result = await this.#store.update<PersonaRecord>(KEY, probe?.revision, (prev) => {
      const base = prev ?? INITIAL
      if (base.head_revision !== expectedRevision) throw new Error('STALE_REVISION')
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
    }).catch((error: unknown) => (error instanceof Error && /^(QUOTA|STALE_REVISION)/u.test(error.message) ? { ok: false as const, code: error.message } : Promise.reject(error)))
    if (!result.ok) return { ok: false, code: result.code }
    this.#mirror = { value: result.record.value, revision: result.record.revision }
    return { ok: true, revision: result.record.value.head_revision }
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
    const result = await this.#store.update<PersonaRecord>(KEY, current?.revision, (prev) => {
      const base = prev ?? INITIAL
      const revoked = { ...base.revokedSources }
      for (const id of sourceIds) {
        const known = revoked[id]
        if (known === undefined || generation > known) revoked[id] = generation
      }
      // Rules citing any revoked source drop out of the ACTIVE set in the same atomic update.
      const rules = base.rules.filter((rule) => rule.evidence_refs.every((ref) => revoked[ref.id] === undefined))
      return { ...base, rules, revokedSources: revoked }
    })
    if (result.ok) this.#mirror = { value: result.record.value, revision: result.record.revision }
    return result.ok ? 'done' : 'failed'
  }

  /** Deletion-state introspection for the restore gate (revoked sources can never be resurrected by a backup). */
  revokedSourceCount(): number {
    return Object.keys(this.#mirror?.value.revokedSources ?? {}).length
  }

  /** Synchronous active rule set for snapshot assembly (empty until the durable record is hydrated). */
  activeRulesSync(): { revision: string; rules: readonly RuleUnit[] } {
    const value = this.#mirror?.value
    return { revision: value?.head_revision ?? INITIAL.head_revision, rules: Object.freeze([...(value?.rules ?? [])]) }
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
