// VS Code's workbench hover: a small card that appears after a delay next to
// the hovered item, in place of the browser's native `title` tooltip. The
// Explorer shows it beside the side bar, level with the hovered row; editor
// tabs show it just below the tab.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

/** `workbench.hover.delay`: how long the pointer rests before a hover shows. */
const HOVER_DELAY_MS = 500
const VIEWPORT_MARGIN = 8

export type HoverPlacement = 'right' | 'below'

interface HoverTarget {
    /** The hovered element; the card is positioned against it. */
    element: Element
    text: string
    placement: HoverPlacement
    /** For `right`: the element whose right edge the card sits beside. */
    boundary?: Element | null
}

interface VisibleHover {
    text: string
    left: number
    top: number
}

export function useHoverCard() {
    const [hover, setHover] = useState<VisibleHover | null>(null)
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
    const card = useRef<HTMLDivElement>(null)
    /** The element whose hover is pending or showing. */
    const current = useRef<Element | null>(null)

    const hide = useCallback(() => {
        clearTimeout(timer.current)
        timer.current = undefined
        current.current = null
        setHover(null)
    }, [])

    // Called on pointer enter and on every pointer move, so a hover that a
    // scroll or key press dismissed comes back when the pointer moves again.
    const show = useCallback((target: HoverTarget) => {
        if (current.current === target.element) return
        clearTimeout(timer.current)
        current.current = target.element
        setHover(null)
        timer.current = setTimeout(() => {
            timer.current = undefined
            if (!target.element.isConnected) {
                current.current = null
                return
            }
            const box = target.element.getBoundingClientRect()
            const edge = target.boundary?.getBoundingClientRect()
            setHover(target.placement === 'right'
                ? { text: target.text, left: (edge ?? box).right + 2, top: box.top }
                : { text: target.text, left: box.left, top: box.bottom + 2 })
        }, HOVER_DELAY_MS)
    }, [])

    // Keep the card inside the viewport once its size is known.
    useLayoutEffect(() => {
        const element = card.current
        if (!element || !hover) return
        const box = element.getBoundingClientRect()
        const left = Math.max(VIEWPORT_MARGIN, Math.min(hover.left, window.innerWidth - box.width - VIEWPORT_MARGIN))
        const top = Math.max(VIEWPORT_MARGIN, Math.min(hover.top, window.innerHeight - box.height - VIEWPORT_MARGIN))
        if (left !== hover.left || top !== hover.top) setHover({ ...hover, left, top })
    }, [hover])

    // Any click, key press or scroll dismisses the hover, as in VS Code.
    useEffect(() => {
        window.addEventListener('pointerdown', hide, true)
        window.addEventListener('keydown', hide, true)
        window.addEventListener('scroll', hide, true)
        window.addEventListener('blur', hide)
        return () => {
            clearTimeout(timer.current)
            window.removeEventListener('pointerdown', hide, true)
            window.removeEventListener('keydown', hide, true)
            window.removeEventListener('scroll', hide, true)
            window.removeEventListener('blur', hide)
        }
    }, [hide])

    const node = hover && (
        <div ref={card} className="web-ide-hover" role="tooltip" style={{ left: hover.left, top: hover.top }}>
            {hover.text}
        </div>
    )

    return { show, hide, node }
}
