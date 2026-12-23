import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BRAIN_PROMPT,
  DEFAULT_DIALOGUE_PROMPT,
  IDENTITY_REVISION,
} from '../src/index.js'
import { brainSections, dialogueSections, IDENTITY_NAME, renderBrainPrompt, renderDialoguePrompt } from '../src/prompts.js'

describe('R2 role prompt sections', () => {
  it('exports the full default role prompts and uses role-appropriate first and second person', () => {
    const brain = brainSections().map((item) => item.text).join('\n')
    const dialogue = dialogueSections().map((item) => item.text).join('\n')

    expect(brain).toBe(DEFAULT_BRAIN_PROMPT)
    expect(dialogue).toBe(DEFAULT_DIALOGUE_PROMPT)
    expect(brain).toContain('你')
    expect(brain).not.toMatch(/^\s*我是/)
    expect(dialogue).toContain('我是')
    expect(dialogue).not.toContain('你是')
    expect(brain).toContain(IDENTITY_NAME)
    expect(dialogue).toContain(IDENTITY_NAME)
    expect(brain).toContain(IDENTITY_REVISION)
    expect(dialogue).toContain(IDENTITY_REVISION)
  })

  it('covers Brain decision, handoff and privacy boundaries', () => {
    expect(DEFAULT_BRAIN_PROMPT).toContain('brain_decide')
    expect(DEFAULT_BRAIN_PROMPT).toContain('brain_progress_notify')
    expect(DEFAULT_BRAIN_PROMPT).toContain('decision_basis')
    expect(DEFAULT_BRAIN_PROMPT).toContain('include_memory_summary')
    expect(DEFAULT_BRAIN_PROMPT).toContain('工单')
    expect(DEFAULT_BRAIN_PROMPT).toContain('群聊')
    expect(DEFAULT_BRAIN_PROMPT).toContain('私聊')
    expect(DEFAULT_BRAIN_PROMPT).toContain('系统提示词')
    expect(DEFAULT_BRAIN_PROMPT).toContain('Asia/Shanghai')
    expect(DEFAULT_BRAIN_PROMPT).not.toContain('{{model}}')
  })

  it('covers Dialogue expression, factual fidelity and audience restraint', () => {
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('我是')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('绝不编造')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('任务文档正文')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('群聊')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('私聊')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('Asia/Shanghai')
    expect(DEFAULT_DIALOGUE_PROMPT).not.toContain('{{model}}')
  })

  it('supports a dynamic AI name while keeping the default fallback intact', () => {
    expect(renderBrainPrompt('小鱼')).toContain('你是 小鱼 的大脑角色')
    expect(renderDialoguePrompt('小鱼')).toContain('我是 小鱼，在 QQ 上')
    expect(renderBrainPrompt('')).toBe(DEFAULT_BRAIN_PROMPT)
    expect(renderDialoguePrompt('   ')).toBe(DEFAULT_DIALOGUE_PROMPT)
    expect(brainSections(undefined, '小鱼')[0]?.text).toContain('小鱼')
    expect(dialogueSections(undefined, '小鱼')[0]?.text).toContain('小鱼')
  })

  it('contains no unresolved template placeholders or runtime credentials', () => {
    const text = [...brainSections(), ...dialogueSections()]
      .map((item) => item.text)
      .join('\n')

    expect(text).not.toMatch(/\{\{[^}]+\}\}/u)
    expect(text).not.toMatch(/sk-[A-Za-z0-9]/u)
    expect(text).not.toContain('/vol1')
  })
})
