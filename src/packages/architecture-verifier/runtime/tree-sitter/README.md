# Vendored Tree-sitter Runtime

This directory makes the Dline architecture verifier library self-contained. It contains:

- `tree-sitter.js` and `tree-sitter.wasm` from `web-tree-sitter` 0.22.6 (MIT);
- selected language grammar WASM files from `tree-sitter-wasms` 0.1.13 (Unlicense);
- architecture-query starting points copied from Dline's Tree-sitter service.

The library does not import `src/services/tree-sitter`, product package scripts or product tests at runtime.

Enabled source extensions are declared in `src/lib/tree-sitter-runtime.ts`. Language queries live in `queries/index.mjs`; `src/lib/tree-sitter-facts.ts` normalizes paths, positions, diagnostics, fact IDs, bounded text and ordering. Swift remains quarantined because this grammar with `web-tree-sitter` 0.22.6 triggers a native Zone OOM at Node 24 shutdown. Verify all query categories and process lifecycle in isolation before adding a language. Syntax support does not prove semantic relationships.
