# Changelog

## [Unreleased]

### Added
- Before a task starts, the composer can temporarily choose a Plan or Act model, thinking effort or budget, and service tier; starting the task applies those choices.

### Changed
- Capability Configuration groups Web Tools and each Profile’s image generation switch and image source, and hides those controls while global image generation is off.

### Fixed
- Switching the task model keeps configured model capabilities, context window, and thinking settings; overrides the selected model does not support are skipped at runtime.
- Preview cards no longer scroll as a whole: only inner content scrolls with themed scrollbars, and card heights round down to whole pixels.
- Fixed the Profile image generation switch being tied to the global Features switch; it now controls image generation for that Profile only, and Profile image generation controls stay hidden while the global switch is off.
