interface ToolUsage {
    readonly tool: string
    readonly count: number
}

export function ToolUsageList({ usage }: { usage: readonly ToolUsage[] }) {
    return (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {usage.map(({ tool, count }) => (
                <li className="flex items-baseline justify-between gap-3 font-mono" key={tool}>
                    <span className="min-w-0 truncate text-foreground" title={tool}>
                        {tool}
                    </span>
                    <span className="shrink-0 text-description tabular-nums">{count}</span>
                </li>
            ))}
        </ul>
    )
}
