import { Arrow as PopoverArrow } from "@radix-ui/react-popover"
import { Arrow as SelectArrow } from "@radix-ui/react-select"
import { type ComponentProps, type RefObject, useLayoutEffect, useState } from "react"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { SelectContent } from "@/components/ui/select"
import { cn } from "@/lib/utils"

export type EditorAnchor = RefObject<{ readonly element: HTMLElement | null }>

type MenuProps =
    | ({ select: true } & ComponentProps<typeof SelectContent>)
    | ({ select?: false; panel?: boolean } & ComponentProps<typeof PopoverContent>)

/** Constrain horizontal movement to the input without restricting space above it. */
export function useMenuBounds(editorRef?: EditorAnchor) {
    const [bounds, setBounds] = useState({ left: 8, right: 8 })
    useLayoutEffect(() => {
        const editor = editorRef?.current?.element
        if (!editor) return
        const measure = () => {
            const { left, right } = editor.getBoundingClientRect()
            const start = Math.max(0, Math.ceil(left))
            const end = Math.max(0, Math.ceil(window.innerWidth - right))
            setBounds((prev) => (prev.left === start && prev.right === end ? prev : { left: start, right: end }))
        }
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(editor)
        window.addEventListener("resize", measure)
        return () => {
            observer.disconnect()
            window.removeEventListener("resize", measure)
        }
    }, [editorRef])
    return bounds
}

/** One frame and pointer for toolbar dialogs, popovers and keyboard-driven selects. */
export function MenuSurface({ bounds, ...props }: MenuProps & { bounds: ReturnType<typeof useMenuBounds> }) {
    const Arrow = props.select ? SelectArrow : PopoverArrow
    const arrow = (
        <Arrow asChild height={7} width={14}>
            <svg aria-hidden="true" className="composer-menu-pointer" viewBox="0 0 14 7">
                <path d="M0 0 7 7 14 0" />
            </svg>
        </Arrow>
    )
    const placement = {
        side: "top",
        align: "center",
        sideOffset: 2,
        arrowPadding: 4,
        collisionPadding: { ...bounds, top: 8, bottom: 8 },
        style: { ...props.style, maxWidth: `calc(100vw - ${bounds.left + bounds.right}px)` },
        className: cn(
            "composer-menu z-[2000] overflow-visible rounded-none rounded-t-[7px] border-[color:var(--menu-stroke)] bg-[var(--menu-surface)] p-0 text-xs text-foreground shadow-lg",
            props.select && "data-[side=top]:translate-y-0 data-[side=bottom]:translate-y-0",
            props.className,
        ),
    } as const
    if (props.select) {
        const { select: _, ...rest } = props
        return <SelectContent {...rest} {...placement} arrow={arrow} position="popper" />
    }
    const { select: _, panel, children, ...rest } = props
    return (
        <PopoverContent {...rest} {...placement} showArrow={false}>
            <div
                className={cn(
                    "overflow-y-auto overscroll-contain rounded-[inherit]",
                    panel ? "flex min-h-0 flex-1 flex-col" : "max-h-[min(70vh,var(--radix-popover-content-available-height))]",
                )}>
                {children}
            </div>
            {arrow}
        </PopoverContent>
    )
}

interface PopupProps extends ComponentProps<typeof PopoverContent> {
    editorRef: EditorAnchor
    triggerRef: RefObject<HTMLElement>
    onDismiss: () => void
    height?: string
}

/** The MCP and capabilities panels use the full available editor width. */
export default function PopupModalContainer({ editorRef, triggerRef, onDismiss, height, ...props }: PopupProps) {
    const bounds = useMenuBounds(editorRef)
    return (
        <Popover onOpenChange={(open) => !open && onDismiss()} open>
            <PopoverAnchor virtualRef={triggerRef} />
            <MenuSurface
                {...props}
                bounds={bounds}
                className="flex w-screen flex-col text-base"
                onEscapeKeyDown={() => triggerRef.current?.querySelector("button")?.focus()}
                onInteractOutside={(event) => {
                    if (event.target instanceof Node && triggerRef.current?.contains(event.target)) event.preventDefault()
                }}
                onOpenAutoFocus={(event) => event.preventDefault()}
                panel
                style={{ height, maxHeight: "var(--radix-popover-content-available-height)" }}
            />
        </Popover>
    )
}
