# Changelog

## [Unreleased]

### Added
- Before a task starts, the composer can temporarily choose a Plan or Act model, thinking effort or budget, and service tier; starting the task applies those choices.
- Added the Grok Subscription (`xai-grok`) provider with profile-scoped xAI OAuth sign-in and refresh, shared Grok model and Responses/Chat Completions protocol settings, and subscription plan, weekly/monthly quota window, and positive prepaid balance tracking.

### Changed
- Capability Configuration groups Web Tools and each Profile’s image generation switch and image source, and hides those controls while global image generation is off.
- Upgraded the xAI provider with Grok 4.7/4.6/4.5/4.3/4.20 models, `/v1/models` remote discovery, Responses API and hosted web search support, and context window, capability, banded pricing, and thinking effort controls.

### Fixed
- Switching the task model keeps configured model capabilities, context window, and thinking settings; overrides the selected model does not support are skipped at runtime.
- Preview cards no longer scroll as a whole: only inner content scrolls with themed scrollbars, and card heights round down to whole pixels.
- Fixed the Profile image generation switch being tied to the global Features switch; it now controls image generation for that Profile only, and Profile image generation controls stay hidden while the global switch is off.
