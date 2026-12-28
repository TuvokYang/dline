# Changelog

## [Unreleased]

### Added
- 未开始任务时，输入栏可为 Plan 和 Act 临时选择模型、思考强度或预算和服务等级，开始任务时应用这些选择。
- 新增 Grok Subscription（`xai-grok`）订阅 Provider：支持与 `openai-codex` 一致的 Profile 级 xAI OAuth 登录与自动刷新、与 xAI 共享的 Grok 模型与 Responses/Chat Completions 协议配置，以及订阅套餐、周/月配额窗口与正数预付余额查询。

### Changed
- 「能力配置」集中管理 Web 工具和各 Profile 的图像生成开关与图像来源，全局图像生成关闭时不显示这些控件。
- 升级 xAI Provider：更新至 Grok 4.7/4.6/4.5/4.3/4.20 系列模型，接入 `/v1/models` 远程拉取，默认支持 Responses API 与托管网页搜索，并补全上下文窗口、能力覆盖、分档定价与思考强度配置。

### Fixed
- 显式指令授权无效时直接拒绝调用，不再显示批准后仍无法执行的审批卡。
- 修正原生工具模式下的纠错提示，明确已授权的显式调用应直接以完整 XML 回复。
- 斜杠命令的显式指令现在包含对应的用户反馈，Skill 和 Workflow 使用各自的指令格式。
- 显式工具调用不再接受模板未声明的属性、字段或 CDATA。
- 将 `/reportbug` 命令说明中的产品名更正为 Dline。
- 切换任务模型时保留已配置的模型能力、上下文窗口和思考设置，当前模型不支持的配置在运行时跳过。
- 预览卡片不再整体滚动，仅内部内容滚动并使用主题滚动条，卡片高度按整像素取整避免溢出。
- 修复 Profile 中的图像生成开关与功能设置中的全局开关联动的问题：Profile 开关现在只控制该 Profile 的图像生成，全局开关关闭时不再显示 Profile 中的图像生成控件。
