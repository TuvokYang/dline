// Simplified Chinese InputQueue delivery prompts — key-value pairs only, no code logic.

const prompts: Record<string, string> = {
    auxiliaryAlignmentV1:
        "以下消息由用户在任务执行过程中发送，现已成为当前对话的一部分。" +
        "它只决定自身请求的内容，不替代你正在执行的任务。" +
        "请保持当前任务目标、未完成事项及其顺序继续有效。" +
        "用 working_respond 回复该消息，把它的请求按顺序纳入，然后继续未完成的工作。" +
        "启用 TODO 跟踪时，若这条消息改变了任务内容、验收标准或执行顺序，必须立即更新待办。结构变化按清单变更流程申请批准；原有事项已覆盖的补充说明无需改清单。" +
        "只有当用户明确要求改变、取消或替换主任务时才改变主任务。" +
        "仅当该消息需要重要决策或要求你停止时，才用 TURN-END 工具交还控制权。",
}

export default prompts
