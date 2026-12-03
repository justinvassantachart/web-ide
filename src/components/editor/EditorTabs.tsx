// VS Code-style editor tab strip. Files auto-save on every keystroke, so
// there is no dirty-dot state — every tab just shows icon · name · close.
// Middle-click closes a tab, like VS Code.
//
// Overflow follows VS Code's tab scroller (multiEditorTabsControl.ts): tabs
// keep their full label instead of shrinking, the active tab is always
// scrolled into view, the vertical mouse wheel moves the strip sideways, and
// a 3px slider overlays the bottom edge while the strip is hovered or moving.

import {
    useCallback, useEffect, useLayoutEffect, useRef, useState,
    type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent,
} from 'react'
import {
    useWorkbenchEditorStore,
    useWorkbenchInstance,
} from '@/web-ide/react/workbench-instance-context'
import { getFileIconUrl } from '@/lib/vscode-icons'
import { Codicon } from '@/components/ui/codicon'
import { useHoverCard } from '@/components/ui/hover-card'

/** VS Code never draws a scrollbar slider shorter than this. */
const MIN_SLIDER_WIDTH = 20
/** How long the slider stays visible after the strip last moved. */
const SLIDER_LINGER_MS = 500

interface StripGeometry {
    /** Current horizontal scroll offset. */
    offset: number
    /** Visible width of the strip. */
    viewport: number
    /** Total width of all tabs. */
    content: number
}

const EMPTY_GEOMETRY: StripGeometry = { offset: 0, viewport: 0, content: 0 }

/** Scrolls `strip` just far enough to show all of `tab`, preferring its start. */
function revealTab(strip: HTMLElement, tab: HTMLElement) {
    const view = strip.getBoundingClientRect()
    const box = tab.getBoundingClientRect()
    const start = box.left - view.left + strip.scrollLeft
    const end = start + box.width
    let next = strip.scrollLeft
    if (end > next + strip.clientWidth) next = end - strip.clientWidth
    if (start < next) next = start
    if (next !== strip.scrollLeft) strip.scrollLeft = next
}

export function EditorTabs() {
    const openFiles = useWorkbenchEditorStore((state) => state.openFiles)
    if (openFiles.length === 0) return null
    return <EditorTabStrip />
}

function EditorTabStrip() {
    const { openFiles, activeFile, setActiveFile, closeFile } = useWorkbenchEditorStore()
    const { workspace } = useWorkbenchInstance()
    const container = useRef<HTMLDivElement>(null)
    const strip = useRef<HTMLDivElement>(null)
    const [geometry, setGeometry] = useState(EMPTY_GEOMETRY)
    const hoverCard = useHoverCard()
    const showTabHover = (element: Element, path: string) => hoverCard.show({
        element,
        text: path.replace('/workspace/', ''),
        placement: 'below',
    })

    const measure = useCallback(() => {
        const element = strip.current
        if (!element) return
        const next = {
            offset: element.scrollLeft,
            viewport: element.clientWidth,
            content: element.scrollWidth,
        }
        setGeometry((previous) => (
            previous.offset === next.offset
            && previous.viewport === next.viewport
            && previous.content === next.content
        ) ? previous : next)
    }, [])

    const revealActiveTab = useCallback(() => {
        const element = strip.current
        const tab = element?.querySelector<HTMLElement>('.nova-tab.active')
        if (element && tab) revealTab(element, tab)
    }, [])

    // Opening, switching or closing a file keeps the active tab on screen.
    useLayoutEffect(() => {
        revealActiveTab()
        measure()
    }, [activeFile, openFiles, measure, revealActiveTab])

    useEffect(() => {
        const element = strip.current
        const host = container.current
        if (!element || !host) return

        let linger: ReturnType<typeof setTimeout> | undefined
        const onScroll = () => {
            measure()
            host.dataset.scrolling = 'true'
            clearTimeout(linger)
            linger = setTimeout(() => { delete host.dataset.scrolling }, SLIDER_LINGER_MS)
        }

        // A plain mouse wheel only reports vertical movement, which cannot
        // scroll a one-row strip. Map it onto the strip; trackpads and
        // Shift+wheel already report horizontal movement and scroll natively.
        const onWheel = (event: WheelEvent) => {
            if (event.ctrlKey || element.scrollWidth <= element.clientWidth) return
            if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
            const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 40
                : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientWidth
                : 1
            element.scrollLeft += event.deltaY * unit
            event.preventDefault()
        }

        element.addEventListener('scroll', onScroll, { passive: true })
        element.addEventListener('wheel', onWheel, { passive: false })
        const observer = typeof ResizeObserver === 'undefined' ? undefined
            : new ResizeObserver(() => { revealActiveTab(); measure() })
        observer?.observe(element)
        return () => {
            clearTimeout(linger)
            delete host.dataset.scrolling
            element.removeEventListener('scroll', onScroll)
            element.removeEventListener('wheel', onWheel)
            observer?.disconnect()
        }
    }, [measure, revealActiveTab])

    const hidden = geometry.content - geometry.viewport
    const overflowing = hidden > 0
    const sliderWidth = overflowing
        ? Math.max(MIN_SLIDER_WIDTH, Math.round(geometry.viewport * geometry.viewport / geometry.content))
        : 0
    const sliderTravel = geometry.viewport - sliderWidth
    const sliderOffset = overflowing ? Math.round(geometry.offset / hidden * sliderTravel) : 0

    const dragSlider = (event: ReactPointerEvent<HTMLDivElement>) => {
        const element = strip.current
        if (!element || event.button !== 0 || sliderTravel <= 0) return
        event.preventDefault()
        const slider = event.currentTarget
        const startX = event.clientX
        const startOffset = element.scrollLeft
        const scale = hidden / sliderTravel
        slider.setPointerCapture(event.pointerId)
        slider.dataset.dragging = 'true'
        const move = (moveEvent: PointerEvent) => {
            element.scrollLeft = startOffset + (moveEvent.clientX - startX) * scale
        }
        const end = () => {
            delete slider.dataset.dragging
            slider.removeEventListener('pointermove', move)
            slider.removeEventListener('pointerup', end)
            slider.removeEventListener('pointercancel', end)
        }
        slider.addEventListener('pointermove', move)
        slider.addEventListener('pointerup', end)
        slider.addEventListener('pointercancel', end)
    }

    const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
        const tabs = strip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
        if (!tabs) return
        let next: number
        switch (event.key) {
            case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break
            case 'ArrowRight': next = (index + 1) % tabs.length; break
            case 'Home': next = 0; break
            case 'End': next = tabs.length - 1; break
            case 'Delete': {
                event.preventDefault()
                const neighbor = tabs[index + 1] ?? tabs[index - 1]
                closeFile(openFiles[index], (path) => workspace.readFile(path))
                neighbor?.focus()
                return
            }
            default: return
        }
        event.preventDefault()
        tabs[next].focus()
        tabs[next].click()
    }

    return (
        <div ref={container} className="nova-tab-strip-container">
            <div ref={strip} className="nova-tab-strip" role="tablist" aria-label="Open editors">
                {openFiles.map((path, index) => {
                    const name = path.split('/').pop() ?? path
                    const active = path === activeFile
                    return (
                        <button
                            key={path}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            tabIndex={active ? 0 : -1}
                            aria-keyshortcuts="Delete"
                            aria-description="Press Delete to close this file."
                            onKeyDown={(event) => onTabKeyDown(event, index)}
                            className={`nova-tab${active ? ' active' : ''}`}
                            onMouseEnter={(event) => showTabHover(event.currentTarget, path)}
                            onMouseMove={(event) => showTabHover(event.currentTarget, path)}
                            onMouseLeave={hoverCard.hide}
                            onClick={() => {
                                if (!active) setActiveFile(path, workspace.readFile(path) ?? '')
                            }}
                            onAuxClick={(e) => {
                                if (e.button === 1) closeFile(path, (candidate) => workspace.readFile(candidate))
                            }}
                        >
                            <img src={getFileIconUrl(name)} className="h-4 w-4" alt="" draggable={false} />
                            <span className="nova-tab-label">{name}</span>
                            <span
                                aria-hidden="true"
                                title={`Close ${name}`}
                                className="nova-tab-close"
                                onClick={(e) => {
                                    e.stopPropagation()
                                    closeFile(path, (candidate) => workspace.readFile(candidate))
                                }}
                            >
                                <Codicon name="close" size={14} />
                            </span>
                        </button>
                    )
                })}
            </div>
            {hoverCard.node}
            {overflowing && (
                <div className="nova-tab-scrollbar" aria-hidden="true">
                    <div
                        className="nova-tab-scrollbar-slider"
                        style={{ width: sliderWidth, transform: `translateX(${sliderOffset}px)` }}
                        onPointerDown={dragSlider}
                    />
                </div>
            )}
        </div>
    )
}
