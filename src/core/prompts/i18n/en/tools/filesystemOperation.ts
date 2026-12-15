export default {
    standardDescription:
        "Create an empty file or directory, or delete, copy, or move filesystem entries without a shell. For file contents, use write_to_file. Deletion does not use a trash folder. Every call requires approval under the tool's policy. Only completed means success. A partial result reports recorded changes, failed steps, and work not executed; inspect the affected paths before continuing. An error reports the failing path and code; a structured cancelled result records no changes. If a restored call has no usable result or only a generic interruption notice, its effects are unknown: verify the affected paths before retrying. Do not assume nothing changed or that changes were rolled back.",
    operationInstruction:
        "Use create, delete, copy, or move. To rename a file or directory, use move with a new name in the same parent directory; never pass rename as the operation.",
    pathInstruction:
        "The source for copy or move, otherwise the target. Use a workspace-relative path, optionally prefixed with @root: in multi-root workspaces. Use an absolute path outside the workspace.",
    destinationInstruction: "Required for copy and move. Omit for create or delete. Uses the same path syntax as path.",
    entryTypeInstruction:
        "file or directory. Required for create. For other operations omit it to use the actual entry type, or provide it as a precondition.",
    recursiveInstruction:
        "Set true to delete a non-empty directory, copy a directory, or replace an existing directory with copy or move. Omit for create. Defaults to false.",
    overwriteInstruction:
        "Permit replacing an existing destination for copy or move, or truncating an existing regular file to empty for create. Omit for delete. Defaults to false. Scope-based auto-approval for overwrite also requires delete permission in the same approval scope.",
    parentsInstruction: "Permit creation of missing parent directories for create, copy, or move. Defaults to false.",
    accessInstruction: "Declare write. Even if you declare read, this operation still requires write permission.",
    safeInstruction:
        "Set true only when the operation is safe. Set false for destructive or uncertain operations, including deleting entries, moving sources, or replacing data; false rules out scope-based auto-approval.",
    scopeInstruction:
        "Use external if either path is outside the workspace, otherwise workspace. Declaring workspace cannot reduce the actual scope.",
    approvalInstruction:
        "Set true to request user approval and rule out scope-based auto-approval. Task-wide approval settings still apply; false does not grant approval.",
}
