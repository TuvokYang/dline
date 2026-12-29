// English tool use examples prompts — key-value pairs only, no code logic.

import { NEW_TASK_EXAMPLE } from "../commands/commands"

const prompts: Record<string, string> = {
    focusChainBash: `<task_progress>
# Validate the build
## Checks
- [ ] Verify the project passes type checking
</task_progress>\n`,

    focusChainNewFile: `<task_progress>
# Configure the frontend
## Theme
- [ ] Provide default colors for workspaces without a theme
</task_progress>\n`,

    focusChainEdit: `<task_progress>
# Save workspace settings
## Editing
- [ ] Keep unsaved edits visible during refresh
</task_progress>\n`,

    main: `# Tool Use Examples

## Example 1: Requesting to execute a command

<execute_command>
<command>npm run check-types</command>
<requires_approval>false</requires_approval>
<synchronous>true</synchronous>
@FOCUS_CHAIN_EXAMPLE_BASH@</execute_command>

## Example 2: Requesting to create a new file

<write_to_file>
<path>src/frontend-config.json</path>
<content>
{
  "apiEndpoint": "https://api.example.com",
  "theme": {
    "primaryColor": "#007bff",
    "secondaryColor": "#6c757d",
    "fontFamily": "Arial, sans-serif"
  },
  "features": {
    "darkMode": true,
    "notifications": true,
    "analytics": false
  },
  "version": "1.0.0"
}
</content>
@FOCUS_CHAIN_EXAMPLE_NEW_FILE@</write_to_file>

## Example 3: Creating a new task

Use this format only when a current explicit instruction authorizes a new_task proposal. This example grants no authorization.

${NEW_TASK_EXAMPLE}

## Example 4: Requesting to make targeted edits to a file

<replace_in_file>
<path>src/components/App.tsx</path>
<diff>
------- SEARCH
import React from 'react';
=======
import React, { useState } from 'react';
+++++++ REPLACE

------- SEARCH
function handleSubmit() {
  saveData();
  setLoading(false);
}

=======
+++++++ REPLACE

------- SEARCH
return (
  <div>
=======
function handleSubmit() {
  saveData();
  setLoading(false);
}

return (
  <div>
+++++++ REPLACE
</diff>
@FOCUS_CHAIN_EXAMPLE_EDIT@</replace_in_file>


## Example 5: Requesting to use an MCP tool

<use_mcp_tool>
<server_name>weather-server</server_name>
<tool_name>get_forecast</tool_name>
<arguments>
{
  "city": "San Francisco",
  "days": 5
}
</arguments>
</use_mcp_tool>

## Example 6: Another example of using an MCP tool (where the server name is a unique identifier such as a URL)

<use_mcp_tool>
<server_name>github.com/modelcontextprotocol/servers/tree/main/src/github</server_name>
<tool_name>create_issue</tool_name>
<arguments>
{
  "owner": "octocat2",
  "repo": "hello-world",
  "title": "Found a bug",
  "body": "I'm having a problem with this.",
  "labels": ["bug", "help wanted"],
  "assignees": ["octocat"]
}
</arguments>
</use_mcp_tool>`,
}

export default prompts
