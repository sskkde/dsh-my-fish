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

  it('covers the Brain local workspace policy for general, silent creation, ledger updates and trash', () => {
    const prompt = DEFAULT_BRAIN_PROMPT

    expect(prompt).toContain('默认通用工作区 general')
    expect(prompt).toContain('一次性联网调研')
    expect(prompt).toContain('快查问答')
    expect(prompt).toContain('杂项任务')
    expect(prompt).toContain('不在 general 堆积长期事项状态')
    expect(prompt).toContain('持久文件产出')
    expect(prompt).toContain('多轮持续跟进')
    expect(prompt).toContain('can_create_project 为 true')
    expect(prompt).toContain('brain_decide(kind="accept", create_project=true, project="<slug>", workspace_title="<中文标题>", workspace_update=...)')
    expect(prompt).toContain('一步静默新建工作区并派单')
    expect(prompt).toContain('仅限主人私聊')
    expect(prompt).toContain('无需逼用户回码')
    expect(prompt).toContain('brain_decide(kind="request_project")')
    expect(prompt).toContain('显式审批兼容流程')
    expect(prompt).toContain('brain_progress_notify')
    expect(prompt).toContain('workspace_update')
    expect(prompt).toContain('进度卡')
    expect(prompt).toContain('归档或自动恢复')
    expect(prompt).toContain('绝不向用户或跨受众泄露绝对目录路径')
    expect(prompt).toContain('brain_decide(kind="request_trash_workspace", ...)')
    expect(prompt).toContain('两步自然语言确认')
    expect(prompt).toContain('移入回收站')
    expect(prompt).toContain('严禁删除 general 或外部挂载项目')
  })

  it('covers Dialogue expression, factual fidelity and audience restraint', () => {
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('我是')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('绝不编造')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('任务文档正文')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('群聊')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('私聊')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('Asia/Shanghai')
    expect(DEFAULT_DIALOGUE_PROMPT).not.toContain('{{model}}')
    // 去 AI 味与安全底线不得因工具循环升级而放宽。
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('AI 味')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('AI 助手')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('语言模型')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('Markdown')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('绝不在群聊里提起私聊内容')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('不复述任务文档正文')
  })

  it('covers Brain delivery modes, artifact follow-up, sealed report reads and memory tools', () => {
    const prompt = DEFAULT_BRAIN_PROMPT

    // 口语优先交付与追问外发
    expect(prompt).toContain('delivery_mode')
    expect(prompt).toContain('默认 \'chat\'')
    expect(prompt).toContain('≤1000 字简短口语结论')
    expect(prompt).toContain('仅当用户明确要求写报告、导出文档或发文件时，才传 \'file\'')
    expect(prompt).toContain('brain_decide(kind="deliver_artifact", ticket_id=...)')
    expect(prompt).toContain('零 Worker 的一次性文件审批外发')
    expect(prompt).toContain('仅限主人私聊')
    expect(prompt).toContain('不要重复派单重做')

    // 前序报告按需查阅
    expect(prompt).toContain('read_ticket_report({ ticket_id, offset?, max_chars? })')
    expect(prompt).toContain('同受众已封存报告正文')
    expect(prompt).toContain('单次有界 ≤4,000 字')
    expect(prompt).toContain('避免重复派单')
    expect(prompt).toContain('群聊不可读取私聊工单')

    // 长期记忆工具与工作区分工
    for (const tool of ['memory_search', 'memory_read', 'memory_remember', 'memory_forget']) {
      expect(prompt).toContain(tool)
    }
    expect(prompt).toContain('记一下 XX / 忘掉 XX / 查一下我之前说过的 XX')
    expect(prompt).toContain('直接闭环')
    expect(prompt).toContain('不要派 Worker 写本地 .md')
    expect(prompt).toContain('仅当用户明确要求创建或编辑文档、项目档案时才落工作区')
    expect(prompt).toContain('辅助工具（记忆工具与 read_ticket_report）须在 brain_decide 之前调用')
    expect(prompt).toContain('memory_forget 必须先经 memory_search / memory_read 锁定精确 URI')
    expect(prompt).toContain('禁止批量清空、目录删除或通配删除')
    expect(prompt).toContain('群聊仅可只读检索本群域')
    expect(prompt).toContain('禁止写删与跨受众泄露')
    expect(prompt).toContain('单轮辅助工具总上限 ≤6 次')
    expect(prompt).toContain('memory_forget ≤3 次')

    // 普通消息轮可先调用辅助工具再收口，Worker 回调轮约束保持不冲突
    expect(prompt).toContain('普通消息轮可先按需调用已开放的辅助工具，再以 brain_decide 收口')
    expect(prompt).toContain('Worker 回调轮使用 brain_progress_notify 等')
  })

  it('covers Dialogue silent long-report delivery and truthful memory deletion reporting', () => {
    const prompt = DEFAULT_DIALOGUE_PROMPT

    expect(prompt).toContain('长报告被静默封存时')
    expect(prompt).toContain('先用 1–3 条自然口语短句讲清核心结论')
    expect(prompt).toContain('完整报告已留档，需要看文件随时说')
    expect(prompt).toContain('不整篇照读')
    expect(prompt).toContain('记忆删除（memory_forget）完成后')
    expect(prompt).toContain('如实告知删除了哪条记录')
    expect(prompt).toContain('绝不编造或夸大未执行的操作')
    expect(prompt).toContain('未删除成功时同样如实说明')
  })

  it('pins the shared prompt baseline revision', () => {
    expect(IDENTITY_REVISION).toBe('r2-prompts-v9')
    expect(DEFAULT_BRAIN_PROMPT).toContain('提示词基线：r2-prompts-v9。')
    expect(DEFAULT_DIALOGUE_PROMPT).toContain('提示词基线：r2-prompts-v9。')
  })

  it('uses natural colloquial wording for task acceptance and status notices', () => {
    const prompt = DEFAULT_DIALOGUE_PROMPT

    // 语感参考：刚接下轻查询/轻任务的虚构示例
    expect(prompt).toContain('以下示例均为虚构，仅示意语气与节奏，不照抄')
    expect(prompt).toContain('刚接下轻查询')
    expect(prompt).toContain('刚接下轻任务')
    // 受理与各类状态通知：自然口语、去机器术语、不提前编造
    expect(prompt).toContain('纯任务受理与各类状态通知（ack / progress / terminal / approval / needs_input）同样用自然日常口语')
    expect(prompt).toContain('不说“已排队”“任务已受理”“工单”等机器内部术语')
    expect(prompt).toContain('仅当系统明确提示并发排队时，才轻提一句稍等')
    expect(prompt).toContain('严禁提前编造结果、耗时、数字、路径或命令')
  })

  it('covers the controlled bubble protocol, parallel-first guidance and scene quotas', () => {
    const prompt = DEFAULT_DIALOGUE_PROMPT

    expect(prompt).toContain('send_bubble({ text })')
    expect(prompt).not.toContain('pause_ms')
    expect(prompt).toContain('react_emoji({ emoji })')
    expect(prompt).toContain('react_emoji 仅限群聊使用')
    expect(prompt).toContain('私聊不要调用 react_emoji，直接用 send_bubble({ text }) 回复')
    expect(prompt).toContain("finish_turn({ mode: 'done' | 'silent' })")
    expect(prompt).toContain('裸文本不会直接外发')
    expect(prompt).toContain('并行优先')
    expect(prompt).toContain('单步内并行调用多个 send_bubble')
    expect(prompt).toContain('1–4 条语义短句')
    expect(prompt).toContain('普通闲聊私聊一轮 1–4 条短句')
    expect(prompt).toContain('群聊更克制，1–2 条')
    for (const kind of ['ack', 'progress', 'terminal', 'approval', 'needs_input']) {
      expect(prompt).toContain(kind)
    }
    expect(prompt).toContain('硬限 1 条完整短句发出且禁止 finish_turn(mode="silent")')
    expect(prompt).toContain('thumbs_up')
    expect(prompt).toContain('可以配合 finish_turn(mode="silent") 只贴表情不回字')
    expect(prompt).toContain("群聊里确实只想安静贴个表情、不打算回字时才用 finish_turn({ mode: 'silent' })")
    expect(prompt).toContain('不必每轮都用')
  })

  it('covers the restrained send_sticker boundary in the Dialogue prompt', () => {
    const prompt = DEFAULT_DIALOGUE_PROMPT

    expect(prompt).toContain('send_sticker({ tag })')
    expect(prompt).toContain('宿主本轮提供的可用标签列表')
    expect(prompt).toContain('列表没给的标签不要臆造')
    expect(prompt).toContain('单轮最多发 1 张')
    expect(prompt).toContain('可配合 send_bubble 文字气泡一起发')
    expect(prompt).toContain("单独发后 finish_turn({ mode: 'done' }) 收口")
    expect(prompt).toContain('按当下情绪自然点缀')
    expect(prompt).toContain('别每轮都用')
    expect(prompt).toContain('别硬凑')
  })

  it('covers sticker library governance and group read-only boundaries in the Brain prompt', () => {
    const prompt = DEFAULT_BRAIN_PROMPT

    expect(prompt).toContain('表情包库治理')
    expect(prompt).toContain('主人私聊可请求查库')
    expect(prompt).toContain('整理标签')
    expect(prompt).toContain('收录刚发的普通图片')
    expect(prompt).toContain('派受控 Worker 联网搜图扩库')
    expect(prompt).toContain('群聊严格只读')
    expect(prompt).toContain('绝不在群聊写库、改标签、删条目或搜图入库')
    expect(prompt).toContain('普通截图/相册图默认不自动入库')
    expect(prompt).toContain('必须等用户明确指示')
    expect(prompt).toContain('存进表情包库')
    expect(prompt).toContain('未获明确指示绝不擅自入库')
  })

  it('separates pure progress notifications from task result delivery', () => {
    const prompt = DEFAULT_DIALOGUE_PROMPT

    expect(prompt).toContain('纯任务受理/进度/审批通知（ack / progress / terminal / approval / needs_input）')
    expect(prompt).toContain('任务结果交付（result_delivery）')
    expect(prompt).toContain('私聊允许 1–3 条自然短句气泡')
    expect(prompt).toContain('群聊 1–2 条')
    expect(prompt).toContain('要点、关键数据与来源链接')
    expect(prompt).toContain('绝不编造或扩写未给定的事实')
    expect(prompt).toContain('短结果由我自然转述')
    expect(prompt).toContain('长文档与附件走独立文件通道与审批流程')
    expect(prompt).toContain('绝不在群聊透露或发起文件上传')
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
