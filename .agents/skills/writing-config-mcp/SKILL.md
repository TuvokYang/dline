---
name: writing-config-mcp
description: Configures Dline MCP servers through workspace `.agents/mcp` descriptors or the global `mcp_settings.json`, covering transport selection, headers and Bearer credentials, environment references, and approval ownership. Use when adding, fixing, or explaining an MCP server configuration. Do not use for implementing MCP transport, OAuth, or connection code.
---

# Write an MCP Server Configuration

Dline has two MCP configuration authorities. Choose the one that matches who should own the server: the project or the machine.

## Choose the Authority

| Authority | Path | Scope | Inline secrets | Auto-approve |
| --- | --- | --- | --- | --- |
| Workspace descriptor | `<workspace>/.agents/mcp/<name>.yaml` or `.json` | Every task in the workspace | Rejected: sensitive values must use `${env:VAR}` | Forced empty |
| Global settings | `<documents>/dline/settings/mcp_settings.json` | The machine | Allowed | Allowed |

`<documents>` is the Dline documents root, overridable with `DLINE_DOCS_DIR`. The global file is created as `{"mcpServers": {}}` on first use.

Workspace descriptors are discovered recursively from `.agents/mcp`. Every `.yaml`, `.yml`, or `.json` file is one server. Editing the directory is picked up by a watcher, so no restart is required.

## Descriptor Shape

The top level carries `name` and optional `description`; every other field is validated by `ServerConfigSchema` (`src/services/mcp/WorkspaceMcpRegistry.ts:128-155`, `src/services/mcp/schemas.ts:7-98`).

```yaml
# .agents/mcp/internal-api.yaml
name: internal-api
description: Internal tools MCP server for project lookup and build status.
type: streamableHttp
url: http://127.0.0.1:4040/mcp
headers:
  Authorization: "Bearer ${env:INTERNAL_API_TOKEN}"
```

Set the referenced variable in the environment that launches VS Code, then restart VS Code. `${env:...}` is expanded at connection time from `process.env` (`src/utils/envExpansion.ts:47-61`).

The equivalent global entry:

```json
{
  "mcpServers": {
    "internal-api": {
      "type": "streamableHttp",
      "url": "http://127.0.0.1:4040/mcp",
      "headers": {
        "Authorization": "Bearer dline-internal-2026"
      }
    }
  }
}
```

`description` is a descriptor-only field. Zod strips it from a global settings entry; the server name is the `mcpServers` key.

## Transport Selection

| Field shape | `type` | Required fields |
| --- | --- | --- |
| Local process | `stdio` | `command`, optional `args`, `cwd`, `env` |
| Server-sent events | `sse` | `url`, optional `headers` |
| Streamable HTTP | `streamableHttp` | `url`, optional `headers` |

- Always write `type` explicitly for a URL-based server. The SSE branch is validated before Streamable HTTP and `type` is optional, so an omitted type resolves to `sse` (`schemas.ts:45-90`).
- `type: http` is not a member of the union. The legacy spelling is `transportType: http`, which maps to `streamableHttp`; new configuration should use `type: streamableHttp`.
- A URL must parse as an absolute URL. `http://127.0.0.1:4040/mcp` is valid; `127.0.0.1:4040/mcp` is not.
- `env` only applies to `stdio`. Remove it from HTTP and SSE entries.

## Headers and Bearer Credentials

Both remote transports pass `headers` to every request:

- Streamable HTTP: `requestInit: { headers: expandedConfig.headers }` (`src/services/mcp/McpHub.ts:731-737`).
- SSE: the same `requestInit.headers`, and an `Authorization` header enables credentials on the event source (`McpHub.ts:650-684`).

Bearer authentication therefore works in both transports. The difference between the two authorities is where the value may live:

- A workspace descriptor rejects an inline sensitive value. `assertNoInlineSecrets` treats `authorization`, `api_key`, `token`, `secret`, `password`, `cookie`, and `credential` as sensitive and requires `${env:...}` (`WorkspaceMcpRegistry.ts:13-15,69-90`). A rejected descriptor is skipped with `[WorkspaceMcpRegistry] Failed to load descriptor`.
- The global settings file has no such check, so an inline Bearer value is valid there.

A `${env:VAR}` reference that has no value is left unchanged and logged as a warning. The request then sends the literal `${env:VAR}` text, so check the Dline output channel when authentication unexpectedly fails.

Do not write `Content-Type` or `Accept` by hand for Streamable HTTP. The SDK negotiates `application/json` and `text/event-stream`; overriding either header breaks initialization.

## Approval and Timeouts

`autoApprove`, `disabledAutoApprove`, `disabled`, and `timeout` exist in the schema, but approval authority differs:

- Workspace descriptors never grant approval. `autoApprove` is replaced with `[]`, and the user or task must approve the tool call (`WorkspaceMcpRegistry.ts:142-144`).
- Global entries may list auto-approved tools, but MCP configuration never overrides `.agentignore` or command permission checks.

`timeout` is in seconds and must meet the minimum in `@shared/mcp`. Prefer leaving it unset unless a slow server genuinely needs a longer deadline.

## Verify

1. Read the Dline output channel for `[WorkspaceMcpRegistry] Failed to load descriptor` or the exact Zod error.
2. Probe the endpoint before blaming Dline:

```bash
curl -i http://127.0.0.1:4040/mcp \
  -H "Authorization: Bearer dline-internal-2026" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0"}}}'
```

3. If the probe works but Dline fails, re-check the resolved descriptor: `type`, URL scheme, and whether the secret reference expanded.

## Common Mistakes

| Symptom | Cause | Fix |
| --- | --- | --- |
| Descriptor silently missing | Inline `Authorization` in `.agents/mcp` | Use `"Bearer ${env:VAR}"` or move the entry to global settings |
| Connection speaks the wrong protocol | `type` omitted, resolved to `sse` | Write `type: streamableHttp` |
| Schema rejects the entry | `type: http` | Use `type: streamableHttp` |
| `description` missing in the UI | Written in `mcp_settings.json` | Descriptions belong to workspace descriptors |
| Auto-approval ignored | Written in a workspace descriptor | Approval remains user/task controlled |
| Server listed but unauthorized | `${env:VAR}` has no value and stayed literal | Set the variable before launching VS Code |
