import React, { createContext, useContext, useLayoutEffect, useState } from "react"
import styled from "styled-components"

interface ChatLayoutProps {
    isHidden: boolean
    children: React.ReactNode
    footerRef: React.RefObject<HTMLElement>
}

const FooterAnchor = createContext<React.RefObject<HTMLElement> | null>(null)

/** A portalled overlay must leave room for the live composer, queue and approvals. */
export function useFooterInset(open: boolean) {
    const footerRef = useContext(FooterAnchor)
    const [inset, setInset] = useState(0)
    useLayoutEffect(() => {
        const footer = footerRef?.current
        if (!open || !footer) return
        const measure = () => setInset(Math.max(0, window.innerHeight - footer.getBoundingClientRect().top))
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(footer)
        window.addEventListener("resize", measure)
        return () => {
            observer.disconnect()
            window.removeEventListener("resize", measure)
        }
    }, [footerRef, open])
    return inset
}

/**
 * Main layout container for the chat view
 * Provides the fixed positioning and flex layout structure
 */
export const ChatLayout: React.FC<ChatLayoutProps> = ({ isHidden, children, footerRef }) => {
    return (
        <ChatLayoutContainer className="view-column" isHidden={isHidden}>
            <FooterAnchor.Provider value={footerRef}>
                <MainContent>{children}</MainContent>
            </FooterAnchor.Provider>
        </ChatLayoutContainer>
    )
}

const ChatLayoutContainer = styled.div.withConfig({
    shouldForwardProp: (prop) => !["isHidden"].includes(prop),
})<{ isHidden: boolean }>`
	display: ${(props) => (props.isHidden ? "none" : "grid")};
	/* The messages row yields first: a bare 1fr keeps its content's min height
	   and pushes the composer below the clipped edge of a short or zoomed view. */
	/* Reserve one line for the four actions, three runtime icons and mode switch. */
	min-width: 250px;
	grid-template-columns: minmax(0, 1fr);
	grid-template-rows: minmax(0, 1fr) auto;
	overflow: hidden;
	padding: 0;
	/* An auto-sized provider wrapper cannot resolve percentage heights. Bound
	   the chat itself so the activity list scrolls instead of moving the footer. */
	height: 100vh;
	min-height: 0;
	position: relative;
`

const MainContent = styled.div`
	display: flex;
	flex-direction: column;
	overflow: hidden;
	min-height: 0;
	grid-row: 1;
`
