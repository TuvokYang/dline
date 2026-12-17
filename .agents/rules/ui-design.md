# Dline Webview UI

Before designing, implementing, changing or reviewing Dline UI, **you must consult the `ui-design` skill**. This includes screenshot feedback, Storybook previews and interaction or layout changes. Use `load_skill` when advertised; if the current profile has no loader or the catalog has not refreshed, read `.agents/skills/ui-design/SKILL.md` directly. Do not reload instructions already supplied for this task.

Keep visual guidance and verification methods in that skill. Preserve the existing interaction, permission, draft and recovery contracts in the owning modules. Follow `engineering-guide.md` for configuration consistency and test boundaries.

Load `implement-i18n` for UI translations, typed messages and language-reactive rendering. Webview Chinese resource filenames use `zh_CN.ts` or `.zh_CN.ts`; runtime language tags and preference values remain `zh-CN`. Model-visible text follows `prompt-engineering.md`.
