import { describe, expect, it } from 'vitest'
import {
  brainSections,
  dialogueSections,
  IDENTITY_NAME,
  IDENTITY_REVISION,
} from '../src/prompts.js'

describe('R2 role prompt sections', () => {
  it('uses the same identity with role-appropriate first and second person', () => {
    const brain = brainSections().map((item) => item.text).join('\n')
    const dialogue = dialogueSections().map((item) => item.text).join('\n')

    expect(brain).toContain('你')
    expect(brain).not.toMatch(/^\s*我是/)
    expect(dialogue).toContain('我是')
    expect(dialogue).not.toContain('你是')
    expect(brain).toContain(IDENTITY_NAME)
    expect(dialogue).toContain(IDENTITY_NAME)
    expect(brain).toContain(IDENTITY_REVISION)
    expect(dialogue).toContain(IDENTITY_REVISION)
  })

  it('contains no task facts and clearly states that learning has not started', () => {
    const text = [...brainSections(), ...dialogueSections()]
      .map((item) => item.text)
      .join('\n')

    expect(text).not.toMatch(/ticket|票号|结论|摘要|命令|路径/i)
    expect(text).toMatch(/尚未学习|目前无日记/)
  })
})
