import { useState } from "react"

export const OptionsButtons = ({
    options,
    selected,
    isActive,
    onSelect,
}: {
    options?: string[]
    selected?: string
    isActive?: boolean
    onSelect?: (option: string) => Promise<void>
}) => {
    const [pending, setPending] = useState(false)
    if (!options?.length) {
        return null
    }

    const hasSelected = selected !== undefined && options.includes(selected)

    return (
        <div className="flex min-w-0 flex-col gap-0.5">
            {options.map((option, index) => (
                <button
                    aria-pressed={option === selected}
                    className="options-button group flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg border-0 bg-transparent px-[6px] py-2 text-left text-sm text-foreground enabled:hover:bg-toolbar-hover focus-visible:bg-toolbar-hover focus-visible:outline-1 focus-visible:outline-border aria-pressed:bg-link/10 disabled:cursor-default"
                    disabled={hasSelected || !isActive || pending || !onSelect}
                    id={`options-button-${index}`}
                    key={index}
                    onClick={async () => {
                        if (hasSelected || !isActive || pending || !onSelect) {
                            return
                        }
                        setPending(true)
                        try {
                            await onSelect(option)
                        } catch (error) {
                            console.error("Error sending option response:", error)
                        } finally {
                            setPending(false)
                        }
                    }}
                    type="button">
                    <span
                        aria-hidden="true"
                        className="grid size-[13px] shrink-0 place-items-center rounded-full border border-description group-enabled:group-hover:border-link group-aria-pressed:border-link">
                        <span className="size-[7px] scale-0 rounded-full bg-link transition-transform duration-150 ease-out group-enabled:group-hover:scale-100 group-focus-visible:scale-100 group-aria-pressed:scale-100 motion-reduce:transition-none" />
                    </span>
                    <span className="ph-no-capture min-w-0 wrap-anywhere whitespace-pre-line">{option}</span>
                </button>
            ))}
        </div>
    )
}
