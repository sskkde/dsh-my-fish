import type { DiaryStore } from '../diary/store.js'
import type { ExpressionStore } from '../expression/sample.js'
import type { PersonaStore } from '../persona/store.js'

/**
 * myfish-side derived-object invalidation (R4 详案 W2.5): myfish consumes an already-verified invalidation and cleans
 * its OWN derived state — persona revisions, diary entries, expression samples and their injection references. It
 * never signs a global policy epoch and never holds the OV tombstone authority (those stay with Router/SA and the OV
 * fork respectively); the same `forget_id` is reconciled by the caller.
 */
export type DerivedComponent = 'persona' | 'diary' | 'expression'
export type DerivedStageState = 'pending' | 'blocked' | 'done' | 'failed' | 'not_applicable'

export interface DerivedStage {
  readonly component: DerivedComponent
  readonly state: DerivedStageState
  readonly removed: number
  readonly evidence_ref?: string
}

export interface DerivedInvalidationResult {
  readonly forget_id: string
  readonly source_ids: readonly string[]
  readonly generation: number
  readonly stages: readonly DerivedStage[]
  /** True only when every derived stage reached `done`; a failed stage keeps the scope blocked for the caller. */
  readonly clean: boolean
}

export interface DerivedStores {
  readonly persona: PersonaStore
  readonly diary: DiaryStore
  readonly expression: ExpressionStore
}

export async function invalidateDerivedSources(
  stores: DerivedStores,
  forget: { forget_id: string; source_ids: readonly string[]; generation: number },
): Promise<DerivedInvalidationResult> {
  const stages: DerivedStage[] = []
  if (forget.source_ids.length === 0) {
    return { forget_id: forget.forget_id, source_ids: forget.source_ids, generation: forget.generation, stages: [], clean: false }
  }
  const persona = await stores.persona.invalidateSources(forget.source_ids, forget.generation)
  stages.push({ component: 'persona', state: persona === 'done' ? 'done' : 'failed', removed: 0, evidence_ref: `persona:${forget.forget_id}` })
  const diary = await stores.diary.invalidateSources(forget.source_ids, forget.generation)
  stages.push({ component: 'diary', state: diary === 'done' ? 'done' : 'failed', removed: removedDiaryCount(stores.diary, forget.source_ids), evidence_ref: `diary:${forget.forget_id}` })
  const expression = await stores.expression.invalidateSources(forget.source_ids, forget.generation)
  stages.push({ component: 'expression', state: expression === 'done' ? 'done' : 'failed', removed: 0, evidence_ref: `expression:${forget.forget_id}` })
  return {
    forget_id: forget.forget_id,
    source_ids: forget.source_ids,
    generation: forget.generation,
    stages,
    clean: stages.every((stage) => stage.state === 'done'),
  }
}

function removedDiaryCount(diary: DiaryStore, sourceIds: readonly string[]): number {
  const revoked = new Set(sourceIds)
  return diary.record().filter((entry) => entry.removed && entry.source_refs.some((ref) => revoked.has(ref.id))).length
}

/**
 * Restore gate, myfish side (R4 详案 W2.8): before any backup/restore is consumed, the caller loads the latest
 * tombstones/watermarks; myfish exposes its own deletion state so a restore cannot resurrect removed derived objects.
 */
export interface DerivedDeletionState {
  readonly persona_revoked_sources: number
  readonly diary_removed_entries: number
  readonly expression_revoked_samples: number
}

export function derivedDeletionState(stores: DerivedStores): DerivedDeletionState {
  return {
    persona_revoked_sources: stores.persona.revokedSourceCount(),
    diary_removed_entries: stores.diary.record().filter((entry) => entry.removed).length,
    expression_revoked_samples: stores.expression.revokedCount(),
  }
}
