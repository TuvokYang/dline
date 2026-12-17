import { type AutoApprovalSettings, isFilesystemApprovalAction } from "@shared/AutoApprovalSettings"
import {
    type AutoApprovalSettingsLike,
    type ConfigurableCeilings,
    type PermissionScopeContext,
    resolveApprovalKind,
} from "../../kernel"
import type { ApprovalPolicyInput, ApprovalPolicyPort, ApprovalPolicyResult } from "./PolicyCommandExecutor"

export interface ApprovalPolicySnapshot {
    readonly settings: AutoApprovalSettingsLike
    readonly ceilings?: ConfigurableCeilings
    readonly blanket?: { readonly yoloMode?: boolean; readonly approveAll?: boolean }
}

export interface ProductionApprovalPolicyAdapterOptions {
    readonly readSnapshot: () => ApprovalPolicySnapshot | Promise<ApprovalPolicySnapshot>
}

/** Build the value-only policy snapshot from the same settings shape admission consumes. */
export function approvalPolicySnapshotOf<T extends AutoApprovalSettings>(
    settings: T,
    blanket: ApprovalPolicySnapshot["blanket"],
): ApprovalPolicySnapshot & { readonly settings: T } {
    return { settings, ceilings: settings.ceilings, blanket }
}

function booleanFact(facts: ApprovalPolicyInput["riskFacts"], key: string): boolean | undefined {
    const value = facts[key]
    return typeof value === "boolean" ? value : undefined
}

/** Evaluates value-only risk facts against one immutable approval-settings snapshot. */
export class ProductionApprovalPolicyAdapter implements ApprovalPolicyPort {
    constructor(private readonly options: ProductionApprovalPolicyAdapterOptions) {}

    async evaluate(input: ApprovalPolicyInput): Promise<ApprovalPolicyResult> {
        if (input.signal.aborted) throw input.signal.reason
        const toolName = input.riskFacts.toolName
        if (typeof toolName !== "string" || toolName.length === 0) throw new Error("MissingPolicyToolName")
        const snapshot = await this.options.readSnapshot()
        if (input.signal.aborted) throw input.signal.reason
        const awayCommand = input.riskFacts.awayCommand
        const filesystemAction = input.riskFacts.filesystemAction
        const context: PermissionScopeContext = {
            ...(awayCommand === "workspace" || awayCommand === "external" ? { awayCommand } : {}),
            isExternalPath: booleanFact(input.riskFacts, "isExternalPath"),
            readsPreviewFile: booleanFact(input.riskFacts, "readsPreviewFile"),
            isSafeCommand: booleanFact(input.riskFacts, "isSafeCommand"),
            isToolAutoApproveEnabled: booleanFact(input.riskFacts, "isToolAutoApproveEnabled"),
            filesystemAction: isFilesystemApprovalAction(filesystemAction) ? filesystemAction : undefined,
            filesystemOverwrite: booleanFact(input.riskFacts, "filesystemOverwrite"),
        }
        const decision = resolveApprovalKind({
            toolName,
            settings: snapshot.settings,
            ceilings: snapshot.ceilings,
            blanket: snapshot.blanket,
            context,
            inheritsApproval: booleanFact(input.riskFacts, "inheritsApproval"),
        })
        return { approved: decision.kind === "none" || decision.kind === "automatic" }
    }
}
