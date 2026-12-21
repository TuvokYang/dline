import { createContext, type ReactNode, useContext } from "react"
import { type EditorAnchor, MenuSurface, useMenuBounds } from "@/components/common/PopupModalContainer"

export const MenuBounds = createContext({ left: 8, right: 8 })

export function ComposerBoundary({ editorRef, children }: { editorRef: EditorAnchor; children: ReactNode }) {
    const bounds = useMenuBounds(editorRef)
    return <MenuBounds.Provider value={bounds}>{children}</MenuBounds.Provider>
}

interface MenuProps {
    "aria-label": string
    children: ReactNode
    className: string
    role?: "listbox"
}

export function ComposerMenuTitle({ children }: { children: string }) {
    return (
        <div className="px-3 py-2 text-xs font-medium" style={{ borderBottom: "1px solid var(--vscode-dropdown-border)" }}>
            {children}
        </div>
    )
}

export function ComposerMenu(props: MenuProps & { onOpenAutoFocus?: (event: Event) => void }) {
    return <MenuSurface {...props} bounds={useContext(MenuBounds)} />
}

export function ComposerSelectMenu(props: MenuProps) {
    return <MenuSurface {...props} bounds={useContext(MenuBounds)} select />
}
