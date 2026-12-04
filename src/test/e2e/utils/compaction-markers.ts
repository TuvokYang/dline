export const COMPACT_INSTRUCTION_TAG = '<explicit_instructions type="summarize_task">'

// Mock expectations search JSON.stringify(requestBody), where attribute quotes are escaped.
export const COMPACT_REQUEST_MARKER = JSON.stringify(COMPACT_INSTRUCTION_TAG).slice(1, -1)

// A rendered message can hide the XML wrapper while still exposing its prose.
export const COMPACT_VISIBLE_TEXT = "Omit instructions for producing this summary."
