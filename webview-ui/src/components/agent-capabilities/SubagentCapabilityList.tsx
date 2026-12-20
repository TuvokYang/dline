import type { ReactNode } from "react"
import styles from "./SubagentCapabilityList.module.css"

export function SubagentCapabilityList({ children }: { children: ReactNode }) {
    return (
        <ul className="m-0 list-none space-y-1.5 p-0 accent-[var(--vscode-button-hoverBackground,var(--vscode-button-background))]">
            {children}
        </ul>
    )
}

export function SubagentCapabilityGroup({
    children,
    heading,
    detailsId,
    collapsed = false,
}: {
    children: ReactNode
    heading: ReactNode
    detailsId?: string
    collapsed?: boolean
}) {
    return (
        <li className={`${styles.group} rounded-sm`}>
            <div className="flex min-w-0 items-center gap-2 px-2.5">{heading}</div>
            <div className="mx-2.5 border-t border-editor-group-border py-1" hidden={collapsed} id={detailsId}>
                {children}
            </div>
        </li>
    )
}

export function SubagentSourceHeading({ children }: { children: ReactNode }) {
    return <h4 className="m-0 min-w-0 break-words py-2.5 text-xs font-medium text-foreground">{children}</h4>
}
