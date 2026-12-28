---
name: add-explicit-instruction
description: Guides development of Dline's built-in slash commands that inject explicit XML tool instructions. Use when adding or changing an explicit instruction, its feedback, XML call format or authorization scope. For a regular catalog tool use add-new-tool.
---

# Add a slash-command explicit instruction

Start with the closest command. `/newrule` is a compact example of a slash command that supplies a one-time XML call. For an alias, reuse the descriptor and expansion of the original command. For a wording change, work in the prompt assets and their snapshots.

## Connect the command to its operation

| User input | Catalog ID | Instruction type | XML root and target tool |
|---|---|---|---|
| `/newrule` | `command.new_rule` | `new_rule` | `new_rule` |
| `/explain-changes` | `command.explain_changes` | `explain_changes` | `generate_explanation` |
| `/deep-planning` | `command.deep_planning` | `deep-planning` | `new_task` |

- Define the trigger, aliases, payload, composition and lifecycle in `BUILTIN_INPUT_SEMANTICS` in `src/shared/input-semantics/catalog.ts`. For a menu entry, follow `src/shared/slashCommands.ts`, `webview-ui/src/utils/slash-commands.ts` and the corresponding `runtime.slash.*` messages.
- In `src/core/slash-commands/index.ts`, map the stable descriptor ID through `BUILTIN_COMMAND_BY_DESCRIPTOR`. Add the built-in name to `BuiltinCommandName`, the renderer to `expandBuiltinCommand` and the typed declaration to `BUILTIN_EXPLICIT_INSTRUCTIONS`. Use the admitted descriptor as the source of command identity.
- For a new instruction type, extend `types.ts` and `policy.ts` in `src/core/task/explicit-instructions/`. Match the declaration's source and target to the operation. For a new execution target, follow `add-new-tool` for identity, admission and handler wiring. Keep explicit-only targets out of the regular Standard and Lite tool lists.

## Write the injected instruction

Use `newRuleToolResponse` and `newRuleXmlToolCallFormat` in `src/core/prompts/i18n/en/commands/commands.ts` as a pair. Register runtime values in the adjacent `index.ts` with `createRuntimeContract` and render through `src/core/prompts/commands.ts`. Keep shared wording in `src/core/prompts/i18n/en/system/toolUseGuidelines.ts`.

Set the wrapper's `type` to the instruction type. For `/newrule`, the entire Markdown body goes between `<explicit_instructions type="new_rule">` and `</explicit_instructions>` in this order:

1. `EXPLICIT_INTRO` supplies `# Invocation Requirements`, the temporary tool's calling instructions and `## Purpose`. Describe the requested outcome under Purpose.
2. `FEEDBACK_SLOT` supplies `## User Feedback` as the second section. `renderCommands` in `src/core/input-semantics/SemanticInputAdmissionService.ts` places quoted text and ordered resources here up to the next active command. For a complete text value, use `withInstructionFeedback` from `src/core/prompts/instruction-xml.ts`.
3. `## Rules` states when to act, the permitted operation, its lifetime and any prerequisites specific to that command.
4. `## Parameters` lists the actual fields in XML order, their meaning and which are optional. Put the tool name and shared usage notice immediately before the XML template, e.g. `new_rule ${EXPLICIT_USAGE}`. It tells the model to use the exact XML format supplied here for this tool outside the regular list.
5. `## Example` shows a complete call. Keep the usage template and the worked example separate. Preserve existing examples when editing the prompt.

The model replies with the operation XML alone, including when ordinary tools use native calls. For example, `/explain-changes` can produce:

```xml
<generate_explanation>
<title>Changes in the latest commit</title>
<from_ref>HEAD~1</from_ref>
<to_ref>HEAD</to_ref>
</generate_explanation>
```

Use the exact root and ordered fields, with XML-escaped plain text as values. For a changed call shape, align `toolParamNames` in `src/core/assistant-message/index.ts`, the field order and optionality in `src/core/assistant-message/explicit-call.ts`, and the consuming handler. `DefaultProductionProviderService.materializeXmlTools` checks the original reply before accepting the parameters.

## Match the command's lifetime

`TaskProviderRequestFactory.grantFromEvidence` uses admitted declarations and paired continuation evidence. `planProductionTool` in `ProductionToolPlanner.ts` inspects the current grant before approval. Route missing, expired or duplicate grants to the existing refusal result. For valid calls, apply the target's approval policy and let `ToolExecutorCoordinator` consume the grant once before execution.

Choose the timing that matches the request: `/newtask` asks for an immediate proposal; a paired rejection can request one revision. `/reportbug` can gather information over several replies. `/deep-planning` proposes the handoff after the plan is complete. `/compact` and `/smol` share the compaction path and its summary request. Skills and Workflows use `capabilityInstructions` and their own host-supplied metadata.

## Check the changed path

For prompt edits, include the rendered command in `src/core/prompts/system-prompt/__tests__/command-profile-snapshot.test.ts`. Run `npm run test:snapshot`, inspect the affected `.snap` files, then rerun the owning suite with `npm run test:run -- src/core/prompts/system-prompt/__tests__/command-profile-snapshot.test.ts`.

For input changes, use `SemanticInputAdmissionService.test.ts` to compare the rules, parameters and example with and without feedback. For execution changes, use `RoundRequest.test.ts` to exercise the generated call with and without a grant. For a changed continuation, exercise its paired result on the affected replay path.
