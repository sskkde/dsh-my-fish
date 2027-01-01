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

/** Compact body-free tombstone retained after a source revocation; it never counts toward active capacity. */
interface DiaryEntryTombstone {
  entry_id: string
  layer: 'entry' | 'week' | 'month'
  event_start: string
  event_end: string
  audience: ContractAudience
  uncertainty: 'verified' | 'qualified'
  source_refs: DiaryCandidate['source_refs']
  parent_entry_ids: readonly string[]
  created_at: string
  day_key: string
  distilled_to: 'entry' | 'week' | 'month'
}

interface DiaryRecord {
  schema_version: 1
  /** Active entries only: removed/revoked entries live in the compact tombstones below. */
  entries: DiaryEntryRecord[]
  quota: { day_key: string; appended: number }
  /** Minimal immutable revocation index: revoked sources can never be injected again. */
  revoked_source_ids?: readonly string[]
  /** Minimal immutable revocation index: revoked entry ids can never be re-appended. */
  revoked_entry_ids?: readonly string[]
  /** Compact tombstones for removed entries (no text body) so the deletion state survives restarts. */
  removed_entries?: readonly DiaryEntryTombstone[]
  /** Rolling-archive trace: ids of entries aged out to keep the active ledger at or below its cap. */
  archived_entry_ids?: readonly string[]
  archived_count?: number
}

interface NormalizedDiaryRecord {
  schema_version: 1
  entries: DiaryEntryRecord[]
  quota: { day_key: string; appended: number }
  revoked_source_ids: string[]
  revoked_entry_ids: string[]
  removed_entries: DiaryEntryTombstone[]
  archived_entry_ids: string[]
  archived_count: number
}

const KEY = 'diary-entries'
export const DIARY_ENTRIES_MAX = 512

function initialDiaryRecord(): NormalizedDiaryRecord {
  return {
    schema_version: 1,
    entries: [],
    quota: { day_key: '', appended: 0 },
    revoked_source_ids: [],
    revoked_entry_ids: [],
    removed_entries: [],
    archived_entry_ids: [],
    archived_count: 0,
  }
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function tombstoneOf(entry: DiaryEntryRecord): DiaryEntryTombstone {
  return {
    entry_id: entry.entry_id,
    layer: entry.layer,
    event_start: entry.event_start,
    event_end: entry.event_end,
    audience: entry.audience,
    uncertainty: entry.uncertainty,
    source_refs: entry.source_refs.map((ref) => Object.freeze({ ...ref })),
    parent_entry_ids: [...entry.parent_entry_ids],
    created_at: entry.created_at,
    day_key: entry.day_key,
    distilled_to: entry.distilled_to,
  }
}

function removedEntryRecord(tombstone: DiaryEntryTombstone): DiaryEntryRecord {
  return {
    entry_id: tombstone.entry_id,
    layer: tombstone.layer,
    event_start: tombstone.event_start,
    event_end: tombstone.event_end,
    // Revoked bodies are not retained; the tombstone carries only trace metadata.
    text: '',
    audience: tombstone.audience,
    uncertainty: tombstone.uncertainty,
    source_refs: tombstone.source_refs,
    parent_entry_ids: tombstone.parent_entry_ids,
    created_at: tombstone.created_at,
    day_key: tombstone.day_key,
    distilled_to: tombstone.distilled_to,
    removed: true,
  }
}

/** Splits legacy inline `removed` rows into tombstones without losing the revocation guarantee. */
function normalizeDiaryRecord(prev: DiaryRecord | undefined): NormalizedDiaryRecord {
  if (prev === undefined) return initialDiaryRecord()
  const revokedSources = new Set<string>(prev.revoked_source_ids ?? [])
  const revokedEntries = new Set<string>(prev.revoked_entry_ids ?? [])
  const removed = new Map<string, DiaryEntryTombstone>()
  for (const tombstone of prev.removed_entries ?? []) removed.set(tombstone.entry_id, tombstone)
  const entries: DiaryEntryRecord[] = []
  for (const entry of prev.entries ?? []) {
    const revokedById = revokedEntries.has(entry.entry_id)
    if (!entry.removed && !revokedById) {
      entries.push(entry)
      continue
    }
    // A legacy inline removed row carried its sources inline; promote them into the immutable indices.
    if (entry.removed) for (const ref of entry.source_refs) revokedSources.add(ref.id)
    revokedEntries.add(entry.entry_id)
    if (!removed.has(entry.entry_id)) removed.set(entry.entry_id, tombstoneOf(entry))
  }
  return {
    schema_version: 1,
    entries,
    quota: prev.quota ?? { day_key: '', appended: 0 },
    revoked_source_ids: [...revokedSources],
    revoked_entry_ids: [...revokedEntries],
    removed_entries: [...removed.values()],
    archived_entry_ids: uniqueStrings(prev.archived_entry_ids ?? []),
    archived_count: prev.archived_count ?? 0,
  }
}

interface ArchiveRoll {
  readonly remaining: DiaryEntryRecord[]
  readonly archived: DiaryEntryRecord[]
}

/**
 * Rolls the oldest already-distilled entries out of the active array (event age, then creation, then id).
 * Their ids remain in the archive index so child entries keep a traceable parent chain.
 * Returns undefined when there are not enough archival candidates, so the caller can fail closed.
 */
function rollArchive(entries: readonly DiaryEntryRecord[], needed: number): ArchiveRoll | undefined {
  if (needed <= 0) return { remaining: [...entries], archived: [] }
  const eligible = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.distilled_to !== 'entry')
    .sort((left, right) => {
      if (left.entry.event_start !== right.entry.event_start) return left.entry.event_start < right.entry.event_start ? -1 : 1
      if (left.entry.created_at !== right.entry.created_at) return left.entry.created_at < right.entry.created_at ? -1 : 1
      if (left.entry.entry_id !== right.entry.entry_id) return left.entry.entry_id < right.entry.entry_id ? -1 : 1
      return left.index - right.index
    })
  if (eligible.length < needed) return undefined
  const selected = eligible.slice(0, needed)
  const selectedIds = new Set(selected.map(({ entry }) => entry.entry_id))
  return {
    remaining: entries.filter((entry) => !selectedIds.has(entry.entry_id)),
    archived: selected.map(({ entry }) => entry),
  }
}

export class DiaryStore implements DiaryPort {
  /** In-memory mirror of the durable record: value + exact CAS revision token (single-writer process). */
  #durable: { value: NormalizedDiaryRecord; revision: string } | undefined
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
    if (this.#durable === undefined && record !== undefined) this.#durable = { value: normalizeDiaryRecord(record.value), revision: record.revision }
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
      const base = normalizeDiaryRecord(prev)
      const entryId = validated.candidate.candidate_id
      // Revocation and idempotency are checked before quota/capacity so a replay keeps its own closed code.
      if (validated.candidate.source_refs.some((ref) => base.revoked_source_ids.includes(ref.id))) throw new Error('DIARY_SOURCE_REVOKED')
      if (base.revoked_entry_ids.includes(entryId)) throw new Error('DIARY_ENTRY_REVOKED')
      if (base.entries.some((entry) => entry.entry_id === entryId) || base.archived_entry_ids.includes(entryId)) throw new Error('DIARY_ENTRY_DUPLICATE')
      // The daily quota counts EVERY new narrative (appends AND applied distills) for the deployment day.
      const used = base.quota.day_key === day ? base.quota.appended : 0
      if (used >= DIARY_DAILY_LIMIT) throw new Error('DIARY_QUOTA_DAY_EXHAUSTED')
      let entries = base.entries
      let archivedIds = base.archived_entry_ids
      let archivedCount = base.archived_count
      if (entries.length >= DIARY_ENTRIES_MAX) {
        const rolled = rollArchive(entries, entries.length + 1 - DIARY_ENTRIES_MAX)
        if (rolled === undefined) throw new Error('DIARY_LEDGER_FULL')
        entries = rolled.remaining
        archivedCount += rolled.archived.length
        archivedIds = uniqueStrings([...archivedIds, ...rolled.archived.map((entry) => entry.entry_id)])
      }
      const entry: DiaryEntryRecord = {
        entry_id: entryId,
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
      return {
        schema_version: 1,
        entries: [...entries, entry],
        quota: { day_key: day, appended: used + 1 },
        revoked_source_ids: base.revoked_source_ids,
        revoked_entry_ids: base.revoked_entry_ids,
        removed_entries: base.removed_entries,
        archived_entry_ids: archivedIds,
        archived_count: archivedCount,
      }
    }).catch((error: unknown) => (error instanceof Error && error.message.startsWith('DIARY') ? { ok: false as const, code: error.message } : Promise.reject(error)))
    if (!result.ok) return { ok: false, code: result.code }
    this.#durable = { value: normalizeDiaryRecord(result.record.value), revision: result.record.revision }
    return { ok: true, entryId: validated.candidate.candidate_id }
  }

  /** Applies distilled week/month candidates; consumes the same daily quota and the same active-entry capacity cap. */
  async applyDistill(candidates: readonly DiaryCandidate[]): Promise<{ ok: true; entryIds: readonly string[] } | { ok: false; code: string }> {
    await this.#hydrate()
    const at = this.#now()
    const day = dayKeyInTz(at, this.#timeZone)
    const result = await this.#store.update<DiaryRecord>(KEY, this.#durable?.revision, (prev) => {
      const base = normalizeDiaryRecord(prev)
      const used = base.quota.day_key === day ? base.quota.appended : 0
      if (used + candidates.length > DIARY_DAILY_LIMIT) throw new Error('DIARY_QUOTA_DAY_EXHAUSTED')
      const entries = base.entries.map((entry) => ({ ...entry }))
      const created: DiaryEntryRecord[] = []
      const createdIds = new Set<string>()
      const revokedEntries = new Set(base.revoked_entry_ids)
      const archivedIds = new Set(base.archived_entry_ids)
      for (const candidate of candidates) {
        const validated = validateDiaryCandidate(candidate, at)
        if (!validated.ok) throw new Error(`DIARY_${validated.code}`)
        if (validated.candidate.layer === 'entry') throw new Error('DIARY_DISTILL_LAYER')
        if (validated.candidate.source_refs.some((ref) => base.revoked_source_ids.includes(ref.id))) throw new Error('DIARY_SOURCE_REVOKED')
        const entryId = validated.candidate.candidate_id
        if (revokedEntries.has(entryId)) throw new Error('DIARY_ENTRY_REVOKED')
        if (archivedIds.has(entryId) || entries.some((entry) => entry.entry_id === entryId) || createdIds.has(entryId)) throw new Error('DIARY_ENTRY_DUPLICATE')
        // Parents must exist (active or traceable archived) and must never be revoked; invalidated parents block distill.
        for (const parentId of validated.candidate.parent_entry_ids) {
          if (revokedEntries.has(parentId)) throw new Error('DIARY_DISTILL_PARENT_MISSING')
          const parent = entries.find((entry) => entry.entry_id === parentId) ?? created.find((entry) => entry.entry_id === parentId)
          if (parent === undefined) {
            if (!archivedIds.has(parentId)) throw new Error('DIARY_DISTILL_PARENT_MISSING')
          } else if (parent.removed) {
            throw new Error('DIARY_DISTILL_PARENT_MISSING')
          }
        }
        const entry: DiaryEntryRecord = {
          entry_id: entryId,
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
        }
        created.push(entry)
        createdIds.add(entryId)
        // Mark the fed parents so the same content never distills twice into the same layer.
        for (const parentId of validated.candidate.parent_entry_ids) {
          const parent = entries.find((item) => item.entry_id === parentId) ?? created.find((item) => item.entry_id === parentId)
          if (parent !== undefined && entryAgeRank(validated.candidate.layer) > entryAgeRank(parent.distilled_to)) {
            parent.distilled_to = validated.candidate.layer
          }
        }
      }
      // `append()` and `applyDistill()` share one effective active cap: distill can never push the ledger past 512.
      let activeEntries = entries
      let archivedEntryIds = base.archived_entry_ids
      let archivedCount = base.archived_count
      const total = activeEntries.length + created.length
      if (total > DIARY_ENTRIES_MAX) {
        const rolled = rollArchive(activeEntries, total - DIARY_ENTRIES_MAX)
        if (rolled === undefined) throw new Error('DIARY_LEDGER_FULL')
        activeEntries = rolled.remaining
        archivedCount += rolled.archived.length
        archivedEntryIds = uniqueStrings([...archivedEntryIds, ...rolled.archived.map((entry) => entry.entry_id)])
      }
      return {
        schema_version: 1,
        entries: [...activeEntries, ...created],
        quota: { day_key: day, appended: used + candidates.length },
        revoked_source_ids: base.revoked_source_ids,
        revoked_entry_ids: base.revoked_entry_ids,
        removed_entries: base.removed_entries,
        archived_entry_ids: archivedEntryIds,
        archived_count: archivedCount,
      }
    }).catch((error: unknown) => (error instanceof Error && error.message.startsWith('DIARY') ? { ok: false as const, code: error.message } : Promise.reject(error)))
    if (!result.ok) return { ok: false, code: result.code }
    this.#durable = { value: normalizeDiaryRecord(result.record.value), revision: result.record.revision }
    return { ok: true, entryIds: candidates.map((candidate) => candidate.candidate_id) }
  }

  async distill(layer: 'week' | 'month', expectedRevision: string, now: string): Promise<{ ok: true; entryIds: readonly string[] } | { ok: false; code: string }> {
    void layer; void expectedRevision; void now
    return { ok: false, code: 'DIARY_DISTILL_USE_PLAN_AND_APPLY' }
  }

  /** Audience-filtered, token-budgeted selection for prompt injection (Dialogue only; callers re-filter by role). */
  select(view: { audience: ContractAudience }, options?: { tokenBudget?: number }): readonly DiaryEntry[] {
    const budget = options?.tokenBudget ?? DIARY_INJECTION_TOKEN_BUDGET
    const value = this.#durable?.value
    const revokedSources = new Set(value?.revoked_source_ids ?? [])
    const entries = (value?.entries ?? [])
      .filter((entry) => !entry.removed && entry.audience === view.audience && !entry.source_refs.some((ref) => revokedSources.has(ref.id)))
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

  /**
   * Internal record view for the distill planner, admin projections and revocation. Active entries come first; revoked
   * tombstones are projected with `removed: true` (body-free) so deletion-state counts survive the active-array split.
   */
  record(): readonly DiaryEntryRecord[] {
    const value = this.#durable?.value
    if (value === undefined) return []
    return [...value.entries, ...value.removed_entries.map(removedEntryRecord)]
  }

  /** Number of active entries rolled out to keep the effective ledger at or below `DIARY_ENTRIES_MAX`. */
  archivedCount(): number {
    return this.#durable?.value.archived_count ?? 0
  }

  /** Internal quota/day state for the distill planner (so plans respect the shared daily budget). */
  quotaState(): { day_key: string; appended: number } {
    return this.#durable?.value.quota ?? { day_key: '', appended: 0 }
  }

  async invalidateSources(sourceIds: readonly string[], generation: number): Promise<'done' | 'failed'> {
    await this.#hydrate()
    const result = await this.#store.update<DiaryRecord>(KEY, this.#durable?.revision, (prev) => {
      const base = normalizeDiaryRecord(prev)
      const revokedSources = new Set(base.revoked_source_ids)
      for (const id of sourceIds) revokedSources.add(id)
      const revokedEntries = new Set(base.revoked_entry_ids)
      const removed = new Map(base.removed_entries.map((tombstone) => [tombstone.entry_id, tombstone]))
      const entries: DiaryEntryRecord[] = []
      for (const entry of base.entries) {
        if (!entry.source_refs.some((ref) => revokedSources.has(ref.id))) {
          entries.push(entry)
          continue
        }
        revokedEntries.add(entry.entry_id)
        if (!removed.has(entry.entry_id)) removed.set(entry.entry_id, tombstoneOf(entry))
      }
      return {
        schema_version: 1,
        entries,
        quota: base.quota,
        revoked_source_ids: [...revokedSources],
        revoked_entry_ids: [...revokedEntries],
        removed_entries: [...removed.values()],
        archived_entry_ids: base.archived_entry_ids,
        archived_count: base.archived_count,
      }
    })
    void generation
    if (!result.ok) return 'failed'
    this.#durable = { value: normalizeDiaryRecord(result.record.value), revision: result.record.revision }
    return 'done'
  }
}

function entryAgeRank(layer: 'entry' | 'week' | 'month'): number {
  return layer === 'entry' ? 0 : layer === 'week' ? 1 : 2
}
