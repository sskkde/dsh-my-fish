export type Role = 'brain' | 'dialogue'
export type Audience = 'group' | 'private' | 'task'

export interface PromptSection {
  readonly id: string
  readonly text: string
}

export interface DiaryEntry {
  readonly at: string
  readonly text: string
}

export interface SnapshotInput {
  readonly role: Role
  readonly audience: Audience
  readonly at: string
}

export interface PersonaSnapshot {
  readonly revision: string
  readonly personaRevision: string
  readonly diaryRevision: string
  readonly moodRevision: string
  readonly moodAsOf: string | null
  readonly diary: readonly DiaryEntry[]
  readonly sections: readonly PromptSection[]
}

export interface MyFishCore {
  readonly revision: string
  snapshot(input: SnapshotInput): PersonaSnapshot
}
