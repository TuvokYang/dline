import { appName } from "@shared/brand/product"

/**
 * Product-owned error presentation for the chat rows.
 *
 * Provider messages, error codes, request ids and diagnostics stay raw payload;
 * only the wrapper, the field labels and the actionable copy are translated.
 */
export const errorsEn = {
    "chatRows.errors.error": "Error",
    "chatRows.errors.apiRequest": "API Request",
    "chatRows.errors.apiRequestLoading": "API Request...",
    "chatRows.errors.apiRequestCancelled": "API Request Cancelled",
    "chatRows.errors.apiRequestFailed": "API Request Failed",
    "chatRows.errors.creditLimitReached": "Credit Limit Reached",
    "chatRows.errors.spendLimitReached": "Spend Limit Reached",
    "chatRows.errors.taskNeedsAttention": "Task Needs Attention",
    "chatRows.errors.unknownApiError": "Unknown API error",
    "chatRows.errors.field.provider": "Provider",
    "chatRows.errors.field.model": "Model",
    "chatRows.errors.field.httpStatus": "HTTP status",
    "chatRows.errors.field.errorCode": "Error code",
    "chatRows.errors.field.requestId": "Request ID",
    "chatRows.errors.diffMismatch": "The model used search patterns that don't match anything in the file. Retrying...",
    "chatRows.errors.ignoredPath": `${appName} tried to access {path} which is blocked by the {file} file.`,
    "chatRows.errors.outOfCredits": "You have run out of credits.",
    "chatRows.errors.currentBalance": "Current Balance:",
    "chatRows.errors.totalSpent": "Total Spent:",
    "chatRows.errors.totalPromotions": "Total Promotions:",
    "chatRows.errors.buyCredits": "Buy Credits",
    "chatRows.errors.spendLimitMessage": ({ limit, period }: { limit: string; period: string }) =>
        `$${limit} ${period} limit has been reached.`,
    "chatRows.errors.budgetPeriod.daily": "daily",
    "chatRows.errors.budgetPeriod.monthly": "monthly",
    "chatRows.errors.usage": ({ period }: { period: string }) => (period ? `${period} usage` : "Usage"),
    "chatRows.errors.resets": "Resets:",
    "chatRows.errors.organizationLimits": "Limits set by your organization.",
    "chatRows.errors.sending": "Sending…",
    "chatRows.errors.requestSent": "Request Sent",
    "chatRows.errors.requestIncrease": "Request Increase",
    "chatRows.errors.boundaryTitle": "Something went wrong displaying this content",
    "chatRows.errors.boundaryBody": ({ message }: { message: string }) => `Error: ${message}`,
    "chatRows.errors.unknownError": "Unknown error",
    "chatRows.errors.compactionFailedTitle": "Conversation Compaction Failed",
    "chatRows.errors.compactionFailedFallback": "Conversation compaction failed before completion.",
    "chatRows.errors.compaction.emptyResponse": "The model returned an empty reply.",
    "chatRows.errors.compaction.missingBlock": "The reply did not contain a <summarize_task> block.",
    "chatRows.errors.compaction.foreignToolCall": "The model called a tool instead of writing the summary.",
    "chatRows.errors.compaction.missingContext": "The <summarize_task> block had no <context> section.",
    "chatRows.errors.compaction.emptyContext": "The <context> section was empty.",
    "chatRows.errors.compaction.unclosedContext": "The <context> section was not closed.",
    "chatRows.errors.compaction.unclosedBlock": "The <summarize_task> block was not closed.",
    "chatRows.errors.compaction.outputLimit": "The reply reached the output token limit before the summary was closed.",
    "chatRows.errors.compaction.providerError": "The provider request failed.",
    "chatRows.errors.compaction.authorizationFailed": "The summary could not be accepted for this compaction request.",
    "chatRows.errors.compaction.cancelled": "Compaction was cancelled.",
} as const
