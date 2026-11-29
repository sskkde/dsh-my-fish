import type { ContractAudience, DiaryCandidate, DiaryEntry, DiaryPort, DomainStore } from '../ports.js'
import { dayKeyInTz, estimateTokens } from '../persona/model.js'
import { DIARY_DAILY_LIMIT, DIARY_INJECTION_TOKEN_BUDGET, validateDiaryCandidate } from './model.js'

/**
 * Diary entries: one durable aggregate record for the whole deployment (R4 详案 §8.2). The ≤3/day quota, the entries
 * and the distill watermarks share the single record so concurrent sessions cannot oversubscribe the day.
 *
 * Read model: the store keeps an in-memory mirror of the durable record (single-writer process) and hydrates it from
 * the DomainStore at construction; synchronous reads before hydration return EMPTY (fail closed — nothing injects).
 */
export interface DiaryEntryRecord {
  entry_id: string
  layer: 'entry' | 'week' | 'month'
  event_start: string
  event_end: string
  text: string
  audience: ContractAudience
  uncertainty: 'verified' | 'qualified'
  source_refs: DiaryCandidate['source_refs']
  parent_entry_ids: readonly string[]
  created_at: string
  day_key: string
  /** Distill high-water: the deepest layer this entry's content already fed (event age only ever grows). */
  distilled_to: 'entry' | 'week' | 'month'
  removed: boolean
}

interface DiaryRecord {
  schema_version: 1
  entries: DiaryEntryRecord[]
  quota: { day_key: string; appended: number }
}

const KEY = 'diary-entries'
const INITIAL: DiaryRecord = { schema_version: 1, entries: [], quota: { day_key: '', appended: 0 } }
const ENTRIES_MAX = 512

export class DiaryStore implements DiaryPort {
  /** In-memory mirror of the durable record: value + exact CAS revision token (single-writer process). */
  #durable: { value: DiaryRecord; revision: string } | undefined
  readonly #store: DomainStore
  readonly #timeZone: string
  readonly #now: () => string

  constructor(store: DomainStore, options: { timeZone?: string; now?: () => string } = {}) {
    this.#store = store
    this.#timeZone = options.timeZone ?? 'Asia/Shanghai'
    this.#now = options.now ?? (() => new Date().toISOString())
    void this.#hydrate()
  }

  async #hydrate(): Promise<void> {
    const record = await this.#store.read<DiaryRecord>(KEY)
    if (this.#durable === undefined && record !== undefined) this.#durable = { value: record.value, revision: record.revision }
  }

  /** Durable revision of the aggregate ('diary-empty-v1' before the first write). */
  async revision(): Promise<string> {
    await this.#hydrate()
    const record = await this.#store.read<DiaryRecord>(KEY)
    return record?.revision ?? 'diary-empty-v1'
  }

  async append(candidate: DiaryCandidate): Promise<{ ok: true; entryId: string } | { ok: false; code: string }> {
    await this.#hydrate()
    const at = this.#now()
    const validated = validateDiaryCandidate(candidate, at)
    if (!validated.ok) return { ok: false, code: validated.code }
    if (validated.candidate.layer !== 'entry') return { ok: false, code: 'DIARY_APPEND_LAYER' }
    const day = dayKeyInTz(at, this.#timeZone)
    const result = await this.#store.update<DiaryRecord>(KEY, this.#durable?.revision, (prev) => {
      const base = prev ?? INITIAL
      if (base.entries.length >= ENTRIES_MAX) throw new Error('DIARY_LEDGER_FULL')
      // The daily quota counts EVERY new narrative (appends AND applied distills) for the deployment day.
      const used = base.quota.day_key === day ? base.quota.appended : 0
      if (used >= DIARY_DAILY_LIMIT) throw new Error('DIARY_QUOTA_DAY_EXHAUSTED')
      if (base.entries.some((entry) => entry.entry_id === validated.candidate.candidate_id)) throw new Error('DIARY_ENTRY_DUPLICATE')
      const entry: DiaryEntryRecord = {
        entry_id: validated.candidate.candidate_id,
        layer: validated.candidate.layer,
        event_start: validated.candidate.event_start,
        event_end: validated.candidate.event_end,
        text: validated.candidate.text_first_person,
        audience: validated.candidate.audience,
        uncertainty: validated.candidate.uncertainty,
        source_refs: validated.candidate.source_refs,
        parent_entry_ids: validated.candidate.parent_entry_ids,
        created_at: at,
        day_key: day,
        distilled_to: 'entry',
        removed: false,
      }
      return { schema_version: 1, entries: [...base.entries, entry], quota: { day_key: day, appended: used + 1 } }
    }).catch((error: unknown) => (error instanceof Error && error.message.startsWith('DIARY') ? { ok: false as const, code: error.message } : Promise.reject(error)))
    if (!result.ok) return { ok: false, code: result.code }
    this.#durable = { value: result.record.value, revision: result.record.revision }
    return { ok: true, entryId: validated.candidate.candidate_id }
  }

  /** Applies distilled week/month candidates; consumes the same daily quota — distill never bypasses it. */
  async applyDistill(candidates: readonly DiaryCandidate[]): Promise<{ ok: true; entryIds: readonly string[] } | { ok: false; code: string }> {
    await this.#hydrate()
    const at = this.#now()
    const day = dayKeyInTz(at, this.#timeZone)
    const result = await this.#store.update<DiaryRecord>(KEY, this.#durable?.revision, (prev) => {
      const base = prev ?? INITIAL
      const used = base.quota.day_key === day ? base.quota.appended : 0
      if (used + candidates.length > DIARY_DAILY_LIMIT) throw new Error('DIARY_QUOTA_DAY_EXHAUSTED')
      const entries = base.entries.map((entry) => ({ ...entry }))
      const created: string[] = []
      for (const candidate of candidates) {
        const validated = validateDiaryCandidate(candidate, at)
        if (!validated.ok) throw new Error(`DIARY_${validated.code}`)
        if (validated.candidate.layer === 'entry') throw new Error('DIARY_DISTILL_LAYER')
        if (entries.some((entry) => entry.entry_id === validated.candidate.candidate_id)) throw new Error('DIARY_ENTRY_DUPLICATE')
        // Parents must exist and stay visible (traceability; an invalidated parent blocks the distill).
        for (const parentId of validated.candidate.parent_entry_ids) {
          const parent = entries.find((entry) => entry.entry_id === parentId)
          if (parent === undefined || parent.removed) throw new Error('DIARY_DISTILL_PARENT_MISSING')
        }
        entries.push({
          entry_id: validated.candidate.candidate_id,
          layer: validated.candidate.layer,
          event_start: validated.candidate.event_start,
          event_end: validated.candidate.event_end,
          text: validated.candidate.text_first_person,
          audience: validated.candidate.audience,
          uncertainty: validated.candidate.uncertainty,
          source_refs: validated.candidate.source_refs,
          parent_entry_ids: validated.candidate.parent_entry_ids,
          created_at: at,
          day_key: day,
          distilled_to: validated.candidate.layer,
          removed: false,
        })
        created.push(validated.candidate.candidate_id)
        // Mark the fed parents so the same content never distills twice into the same layer.
        for (const parentId of validated.candidate.parent_entry_ids) {
          const parent = entries.find((entry) => entry.entry_id === parentId)
          if (parent !== undefined && entryAgeRank(validated.candidate.layer) > entryAgeRank(parent.distilled_to)) {
            parent.distilled_to = validated.candidate.layer
          }
        }
      }
      return { schema_version: 1, entries, quota: { day_key: day, appended: used + candidates.length } }
    }).catch((error: unknown) => (error instanceof Error && error.message.startsWith('DIARY') ? { ok: false as const, code: error.message } : Promise.reject(error)))
    if (!result.ok) return { ok: false, code: result.code }
    this.#durable = { value: result.record.value, revision: result.record.revision }
    return { ok: true, entryIds: candidates.map((candidate) => candidate.candidate_id) }
  }

  async distill(layer: 'week' | 'month', expectedRevision: string, now: string): Promise<{ ok: true; entryIds: readonly string[] } | { ok: false; code: string }> {
    void layer; void expectedRevision; void now
    return { ok: false, code: 'DIARY_DISTILL_USE_PLAN_AND_APPLY' }
  }

  /** Audience-filtered, token-budgeted selection for prompt injection (Dialogue only; callers re-filter by role). */
  select(view: { audience: ContractAudience }, options?: { tokenBudget?: number }): readonly DiaryEntry[] {
    const budget = options?.tokenBudget ?? DIARY_INJECTION_TOKEN_BUDGET
    const entries = (this.#durable?.value.entries ?? [])
      .filter((entry) => !entry.removed && entry.audience === view.audience)
      .sort((a, b) => a.event_start < b.event_start ? 1 : a.event_start > b.event_start ? -1 : a.entry_id < b.entry_id ? 1 : -1)
    const selected: DiaryEntry[] = []
    let used = 0
    for (const entry of entries) {
      const tokens = estimateTokens(entry.text)
      if (used + tokens > budget) continue
      used += tokens
      selected.push(Object.freeze({ entry_id: entry.entry_id, at: entry.event_start, text: entry.text }))
    }
    return Object.freeze(selected)
  }

  /** Internal record view for the distill planner and revocation. */
  record(): readonly DiaryEntryRecord[] {
    return this.#durable?.value.entries ?? []
  }

  /** Internal quota/day state for the distill planner (so plans respect the shared daily budget). */
  quotaState(): { day_key: string; appended: number } {
    return this.#durable?.value.quota ?? { day_key: '', appended: 0 }
  }

  async invalidateSources(sourceIds: readonly string[], generation: number): Promise<'done' | 'failed'> {
    await this.#hydrate()
    const result = await this.#store.update<DiaryRecord>(KEY, this.#durable?.revision, (prev) => {
      const base = prev ?? INITIAL
      const revoked = new Set(sourceIds)
      const entries = base.entries.map((entry) => entry.source_refs.some((ref) => revoked.has(ref.id)) ? { ...entry, removed: true } : entry)
      return { ...base, entries }
    })
    void generation
    if (!result.ok) return 'failed'
    this.#durable = { value: result.record.value, revision: result.record.revision }
    return 'done'
  }
}

function entryAgeRank(layer: 'entry' | 'week' | 'month'): number {
  return layer === 'entry' ? 0 : layer === 'week' ? 1 : 2
}
