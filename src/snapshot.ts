import { createHash } from 'node:crypto'
import type {
  DiaryEntry,
  MyFishCore,
  PersonaSnapshot,
  PromptSection,
  SnapshotInput,
} from './ports.js'
import { brainSections, dialogueSections, IDENTITY_REVISION } from './prompts.js'

const DIARY_REVISION = 'diary-empty-v1'
const MOOD_REVISION = 'mood-disabled-v1'

function freezeSections(sections: readonly PromptSection[]): readonly PromptSection[] {
  return Object.freeze(sections.map((item) => Object.freeze({ ...item })))
}

export function buildSnapshot(core: Pick<MyFishCore, 'revision'>, input: SnapshotInput): PersonaSnapshot {
  const personaRevision = core.revision || IDENTITY_REVISION
  const diaryRevision = DIARY_REVISION
  const moodRevision = MOOD_REVISION
  const revision = createHash('sha256')
    .update(JSON.stringify([personaRevision, diaryRevision, moodRevision, input.role, input.audience]))
    .digest('hex')
    .slice(0, 16)
  const sections = freezeSections(input.role === 'brain' ? brainSections() : dialogueSections())
  const diary: readonly DiaryEntry[] = Object.freeze([])

  return Object.freeze({
    revision,
    personaRevision,
    diaryRevision,
    moodRevision,
    moodAsOf: null,
    diary,
    sections,
  })
}
