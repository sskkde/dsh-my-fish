import { describe, expect, it } from 'vitest'
import { createMyFishCore } from '../src/index.js'
import type { SnapshotInput } from '../src/ports.js'

const at = '2026-11-11T00:00:00.000Z'

describe('R2 immutable persona snapshots', () => {
  it('returns the same revision and fields for repeated identical input', () => {
    const core = createMyFishCore()
    const input: SnapshotInput = { role: 'brain', audience: 'group', at }
    const first = core.snapshot(input)
    const second = core.snapshot(input)

    expect(second.revision).toBe(first.revision)
    expect(second).toEqual(first)
  })

  it('freezes the snapshot and its arrays and entries', () => {
    const snapshot = createMyFishCore().snapshot({ role: 'dialogue', audience: 'private', at })

    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot.sections)).toBe(true)
    expect(Object.isFrozen(snapshot.diary)).toBe(true)
    expect(snapshot.sections.every((section) => Object.isFrozen(section))).toBe(true)
  })

  it('starts with no diary entries and no mood timestamp', () => {
    const snapshot = createMyFishCore().snapshot({ role: 'dialogue', audience: 'private', at })

    expect(snapshot.diary).toEqual([])
    expect(snapshot.moodAsOf).toBeNull()
  })

  it('keeps role sections audience-neutral without exposing private material', () => {
    const core = createMyFishCore()
    const group = core.snapshot({ role: 'dialogue', audience: 'group', at })
    const privateAudience = core.snapshot({ role: 'dialogue', audience: 'private', at })

    expect(group.sections).toEqual(privateAudience.sections)
  })

  it('keeps the same content revision at a different wall-clock time (a new generation reads the published snapshot)', () => {
    const core = createMyFishCore()
    const first = core.snapshot({ role: 'dialogue', audience: 'group', at: '2026-11-19T00:00:00.000Z' })
    const later = core.snapshot({ role: 'dialogue', audience: 'group', at: '2026-11-19T03:00:00.000Z' })
    expect(later.revision).toBe(first.revision)
    expect(core.snapshot({ role: 'dialogue', audience: 'private', at: '2026-11-19T00:00:00.000Z' }).revision).not.toBe(first.revision)
  })

  it('changes sections and revision when the role changes', () => {
    const core = createMyFishCore()
    const brain = core.snapshot({ role: 'brain', audience: 'private', at })
    const dialogue = core.snapshot({ role: 'dialogue', audience: 'private', at })

    expect(brain.sections).not.toEqual(dialogue.sections)
    expect(brain.revision).not.toBe(dialogue.revision)
  })
})
