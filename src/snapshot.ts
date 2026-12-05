import { createHash } from 'node:crypto'
import type {
  DiaryEntry,
  MyFishCore,
  PersonaSnapshot,
  PromptSection,
  SnapshotInput,
} from './ports.js'
import { mapAudience } from './ports.js'
import {
  DEFAULT_BRAIN_PROMPT,
  DEFAULT_DIALOGUE_PROMPT,
  brainSections,
  dialogueSections,
  IDENTITY_REVISION,
  personaSections,
  diarySections,
  expressionSections,
} from './prompts.js'
import type { DiaryStore } from './diary/store.js'
import type { ExpressionStore } from './expression/sample.js'
import type { PersonaStore } from './persona/store.js'

const DIARY_REVISION = 'diary-empty-v1'
const MOOD_REVISION = 'mood-disabled-v1'

function freezeSections(sections: readonly PromptSection[]): readonly PromptSection[] {
  return Object.freeze(sections.map((item) => Object.freeze({ ...item })))
}

export interface SnapshotStores {
  readonly persona: PersonaStore
  readonly diary: DiaryStore
  readonly expression: ExpressionStore
}

/**
 * R4: fixed per-turn snapshot. The local audience is runtime-mapped to the contract audience (fail closed); persona
 * rules and Dialogue-only diary/expression injections come from the bounded stores; mood stays disabled (P1 off).
 */
export function buildSnapshot(core: Pick<MyFishCore, 'revision'>, input: SnapshotInput, stores?: SnapshotStores): PersonaSnapshot {
  const mapped = mapAudience(input.audience)
  if (!mapped.ok) throw new Error(`AUDIENCE_UNKNOWN:${String(input.audience)}`)
  const audience = mapped.audience
  const defaultPrompt = input.role === 'brain' ? DEFAULT_BRAIN_PROMPT : DEFAULT_DIALOGUE_PROMPT
  const basePrompt = typeof input.basePromptOverride === 'string' && input.basePromptOverride.trim() !== ''
    ? input.basePromptOverride
    : defaultPrompt
  const basePromptHash = createHash('sha256').update(basePrompt, 'utf8').digest('hex')
  const persona = stores?.persona.activeRulesSync() ?? { revision: core.revision || IDENTITY_REVISION, rules: [] }
  const personaSources = stores?.persona.activeSourceDependenciesSync() ?? Object.freeze([])
  const personaRevision = persona.rules.length > 0 ? persona.revision : (core.revision || IDENTITY_REVISION)
  const diaryEntries: readonly DiaryEntry[] = stores !== undefined && input.role === 'dialogue'
    ? stores.diary.select({ audience })
    : Object.freeze([])
  const diaryRevision = stores !== undefined
    ? `${DIARY_REVISION}:${stores.diary.record().filter((entry) => !entry.removed).length}:${diaryEntries.length}`
    : DIARY_REVISION
  const expressionSamples = stores !== undefined && input.role === 'dialogue'
    ? stores.expression.select({ audience })
    : Object.freeze([])
  const moodRevision = MOOD_REVISION
  // The revision identifies the CONTENT a turn is assembled from (persona/diary/mood versions, role, audience), not
  // the wall-clock instant: two generations of the same role must read the same published snapshot revision.
  const revision = createHash('sha256')
    .update(JSON.stringify([personaRevision, diaryRevision, moodRevision, input.role, audience, basePromptHash]))
    .digest('hex')
    .slice(0, 16)
  const base = input.role === 'brain' ? brainSections(basePrompt) : dialogueSections(basePrompt)
  const sections = freezeSections([
    ...base,
    ...personaSections(input.role, persona.rules),
    ...(input.role === 'dialogue' ? diarySections(diaryEntries) : []),
    ...(input.role === 'dialogue' ? expressionSections(expressionSamples) : []),
  ])

  return Object.freeze({
    revision,
    personaRevision,
    diaryRevision,
    moodRevision,
    moodAsOf: null,
    diary: Object.freeze(diaryEntries),
    expressionSamples: Object.freeze(expressionSamples.map((sample) => Object.freeze({ sample_id: sample.sample_id, text: sample.text }))),
    sections,
    personaSources,
    audience,
  })
}
