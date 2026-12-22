import type { DialogActionRule, DialogInteraction } from "./types"

const LEGACY_PROFILE_FAILURE_KIND = "profile_failure"
const RETRY_ACTION_RULES: readonly DialogActionRule[] = [
    { actionId: "retry", payloadPolicy: "draft" },
    { actionId: "start_new_task", payloadPolicy: "draft" },
]

/**
 * Restore a legacy Profile-rejection dialog as a manual Retry.
 *
 * Earlier snapshots gave rejected credentials their own interaction kind, which
 * carried typed-reply actions and hid Retry. Treating that stored dialog as
 * `error_retry` lets the user resend the failed round after fixing the Profile.
 */
export function normalizeLegacyDialog(interaction: DialogInteraction): DialogInteraction {
    if (interaction.kind !== LEGACY_PROFILE_FAILURE_KIND) return interaction
    return { ...interaction, kind: "error_retry", actionRules: RETRY_ACTION_RULES }
}
