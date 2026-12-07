import {
    useRef, useEffect, useLayoutEffect, useState, useMemo, useCallback,
    type KeyboardEvent, type ReactNode,
} from 'react'
import type { VFSNode } from '@/store/files-store'
import {
    useWorkbenchEditorStore,
    useWorkbenchFilesStore,
    useWorkbenchInstance,
} from '@/web-ide/react/workbench-instance-context'
import { useWebIDEHost as useIDEHost } from '@/web-ide/react/host-context'
import { normalizePublicWorkspacePath } from '@/web-ide/core/workspace-controller'
import { getFileIconUrl, getFolderIconUrl } from '@/lib/vscode-icons'
import { useHoverCard } from '@/components/ui/hover-card'
import './explorer.css'
import { ImageAssetPreview } from './ImageAssetPreview'
import { DEFAULT_IMAGE_LIMITS, type WorkspaceAssetRefV1 } from '@/assets/contracts'
import { inspectImage } from '@/assets/validation'
import { createBrowserImageCodec } from '@/assets/browser-codec'
import { useShowEditor } from '@/web-ide/react/editor-navigation-context'

const ROOT = '/workspace'
const WORKSPACE_LABEL = 'Workspace'

// ── Flatten the visible tree into a row list ──────────────────────
// VS Code's tree renders the visible subset as a flat list with depth
// metadata. We mirror that: gives O(1) keyboard nav and avoids deep
// React subtree re-renders when a single row's selection state changes.

type Row = {
    node: VFSNode
    depth: number
}

function flattenVisible(nodes: VFSNode[], expanded: Set<string>, depth = 0): Row[] {
    const rows: Row[] = []
    for (const node of nodes) {
        rows.push({ node, depth })
        if (node.isDirectory && expanded.has(node.path) && node.children?.length) {
            rows.push(...flattenVisible(node.children, expanded, depth + 1))
        }
    }
    return rows
}

// ── Codicon helper ────────────────────────────────────────────────

function Codicon({ name, className = '' }: { name: string; className?: string }) {
    return <span className={`codicon codicon-${name} ${className}`} aria-hidden="true" />
}

// ── Inline input (rename + create) ────────────────────────────────

function InlineInput({
    defaultValue, onSubmit, onCancel,
}: {
    defaultValue?: string
    onSubmit: (name: string) => void
    onCancel: () => void
}) {
    const ref = useRef<HTMLInputElement>(null)
    const [value, setValue] = useState(defaultValue ?? '')
    const submitted = useRef(false)

    useEffect(() => {
        ref.current?.focus()
        if (defaultValue) {
            const dot = defaultValue.lastIndexOf('.')
            ref.current?.setSelectionRange(0, dot > 0 ? dot : defaultValue.length)
        }
    }, [defaultValue])

    const handleKey = (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') {
            e.preventDefault()
            if (value.trim()) { submitted.current = true; onSubmit(value.trim()) }
        } else if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
        }
    }

    return (
        <span className="vsx-input-wrap">
            <input
                ref={ref}
                className="vsx-input"
                aria-label={defaultValue ? `Rename ${defaultValue}` : 'New file name'}
                value={value}
                onChange={(e) => { submitted.current = false; setValue(e.target.value) }}
                onKeyDown={handleKey}
                onBlur={() => { if (!submitted.current) { submitted.current = true; if (value.trim()) onSubmit(value.trim()); else onCancel() } }}
                spellCheck={false}
            />
        </span>
    )
}

// ── Context menu ──────────────────────────────────────────────────

type MenuItem =
    | { kind: 'item'; label: string; onClick: () => void; danger?: boolean }
    | { kind: 'separator' }

function ContextMenu({
    x, y, items, onClose,
}: {
    x: number
    y: number
    items: MenuItem[]
    onClose: (restoreFocus?: boolean) => void
}) {
    const ref = useRef<HTMLDivElement>(null)
    useEffect(() => {
        const onDown = (e: MouseEvent) => {
            if (!ref.current?.contains(e.target as Node)) onClose()
        }
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (e.key === 'Escape') { e.preventDefault(); onClose(true) }
        }
        window.addEventListener('mousedown', onDown)
        window.addEventListener('keydown', onKey)
        return () => {
            window.removeEventListener('mousedown', onDown)
            window.removeEventListener('keydown', onKey)
        }
    }, [onClose])

    useEffect(() => { ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus() }, [])

    // Clamp to viewport so the menu doesn't bleed off the right/bottom edges.
    // useLayoutEffect: the menu must be measured after render but repositioned
    // before paint, or it would flash at the unclamped coordinates.
    useLayoutEffect(() => {
        const el = ref.current
        if (!el) return
        const r = el.getBoundingClientRect()
        const nx = x + r.width > window.innerWidth ? window.innerWidth - r.width - 4 : x
        const ny = y + r.height > window.innerHeight ? window.innerHeight - r.height - 4 : y
        el.style.left = `${nx}px`
        el.style.top = `${ny}px`
    }, [x, y])

    return (
        <div ref={ref} className="vsx-context-menu" style={{ left: x, top: y }} role="menu" aria-label="File actions"
          onKeyDown={(event) => {
            const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
            const index = items.indexOf(document.activeElement as HTMLButtonElement)
            const next = event.key === 'ArrowDown' ? (index + 1) % items.length
              : event.key === 'ArrowUp' ? (index - 1 + items.length) % items.length
              : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : undefined
            if (next !== undefined) { event.preventDefault(); items[next]?.focus() }
            if (event.key === 'Tab') onClose()
          }}>
            {items.map((it, i) =>
                it.kind === 'separator' ? (
                    <div key={i} className="vsx-menu-separator" />
                ) : (
                    <button
                        type="button"
                        tabIndex={-1}
                        key={i}
                        className={`vsx-menu-item${it.danger ? ' danger' : ''}`}
                        role="menuitem"
                        onClick={() => {
                            onClose(true)
                            it.onClick()
                        }}
                    >
                        {it.label}
                    </button>
                )
            )}
        </div>
    )
}

// ── Tree row ──────────────────────────────────────────────────────

function TreeRow({
    row, isExpanded, isSelected, isFocused, isDropTarget, activeGuide,
    onClick, onContextMenu, onTwistieClick, onHover, onHoverEnd, renaming, onRenameSubmit, onRenameCancel,
}: {
    row: Row
    isExpanded: boolean
    isSelected: boolean
    isFocused: boolean
    isDropTarget: boolean
    /** Index of the indent guide that belongs to the focused item's folder. */
    activeGuide: number
    onHover: (element: HTMLElement) => void
    onHoverEnd: () => void
    onClick: () => void
    onContextMenu: (e: React.MouseEvent) => void
    onTwistieClick: (e: React.MouseEvent) => void
    renaming: boolean
    onRenameSubmit: (name: string) => void
    onRenameCancel: () => void
}) {
    const { node, depth } = row
    const isDir = node.isDirectory
    const paddingLeft = 8 + depth * 8

    const iconUrl = isDir
        ? getFolderIconUrl(node.name, isExpanded)
        : getFileIconUrl(node.name)

    return (
        <div
            className={`vsx-row${isSelected ? ' selected' : ''}${isFocused ? ' focused' : ''}${isDropTarget ? ' drop-target' : ''}`}
            data-upload-folder={isDir ? node.path : node.path.slice(0, node.path.lastIndexOf('/'))}
            style={{ paddingLeft }}
            onClick={onClick}
            onContextMenu={onContextMenu}
            onMouseEnter={(event) => onHover(event.currentTarget)}
            onMouseMove={(event) => onHover(event.currentTarget)}
            onMouseLeave={onHoverEnd}
            id={`vsx-${encodeURIComponent(node.path)}`}
            role="treeitem"
            aria-selected={isSelected}
            aria-label={node.name}
            aria-expanded={isDir ? isExpanded : undefined}
            aria-level={depth + 1}
        >
            {depth > 0 && (
                <span className="vsx-indent">
                    {Array.from({ length: depth }, (_, i) => (
                        <span key={i} className={`vsx-indent-guide${i === activeGuide ? ' active' : ''}`} />
                    ))}
                </span>
            )}
            <span
                className={`vsx-twistie${isDir ? (isExpanded ? ' expanded' : '') : ' empty'}`}
                onClick={isDir ? onTwistieClick : undefined}
            >
                {isDir && <Codicon name="chevron-right" />}
            </span>
            <img className="vsx-icon" src={iconUrl} alt="" draggable={false} />
            {renaming ? (
                <InlineInput
                    defaultValue={node.name}
                    onSubmit={onRenameSubmit}
                    onCancel={onRenameCancel}
                />
            ) : (
                <span className="vsx-label">{node.name}</span>
            )}
        </div>
    )
}

function InlineCreateRow({
    depth, onSubmit, onCancel,
}: {
    depth: number
    onSubmit: (name: string) => void
    onCancel: () => void
}) {
    const iconUrl = getFileIconUrl('untitled')
    return (
        <div className="vsx-row" style={{ paddingLeft: 8 + depth * 8 }}>
            {depth > 0 && (
                <span className="vsx-indent">
                    {Array.from({ length: depth }, (_, i) => (
                        <span key={i} className="vsx-indent-guide" />
                    ))}
                </span>
            )}
            <span className="vsx-twistie empty" />
            <img className="vsx-icon" src={iconUrl} alt="" draggable={false} />
            <InlineInput onSubmit={onSubmit} onCancel={onCancel} />
        </div>
    )
}

// ── Explorer ──────────────────────────────────────────────────────

export function FileExplorer() {
    const showEditor = useShowEditor()
    const files = useWorkbenchFilesStore((s) => s.files)
    const expandedDirs = useWorkbenchFilesStore((s) => s.expandedDirs)
    const toggleDir = useWorkbenchFilesStore((s) => s.toggleDir)
    const expandDir = useWorkbenchFilesStore((s) => s.expandDir)
    const { activeFile, setActiveFile } = useWorkbenchEditorStore()
    const instance = useWorkbenchInstance()
    const host = useIDEHost()
    const readOnly = host?.workspace?.readOnly === true

    const canCreate = !readOnly && host?.workspace?.allowFileCreation !== false
    const fileInput = useRef<HTMLInputElement>(null)
    const uploadFolder = useRef(ROOT)
    const uploadAbort = useRef<AbortController | undefined>(undefined)
    const [uploading, setUploading] = useState(false)
    const [dropFolder, setDropFolder] = useState<string | null>(null)
    useEffect(() => () => uploadAbort.current?.abort(), [])
    useEffect(() => {
        if (!dropFolder || dropFolder === ROOT) return
        const timer = window.setTimeout(() => expandDir(dropFolder), 600)
        return () => window.clearTimeout(timer)
    }, [dropFolder, expandDir])

    const treeRef = useRef<HTMLDivElement>(null)
    const [error, setError] = useState<string | null>(null)
    const [deleted, setDeleted] = useState<{ path: string; files: Record<string, string>; assets: readonly WorkspaceAssetRefV1[]; active: string | null } | null>(null)
    const [previewPath, setPreviewPath] = useState<string>()
    const [importing, setImporting] = useState(false)
    const [importStage, setImportStage] = useState('Checking image…')
    const [restoring, setRestoring] = useState(false)
    const importAbort = useRef<AbortController | undefined>(undefined)
    useEffect(() => () => { importAbort.current?.abort(); importAbort.current = undefined }, [])
    const imageInput = useRef<HTMLInputElement>(null)
    const [focusedPath, setFocusedPath] = useState<string | null>(null)
    const [renamingPath, setRenamingPath] = useState<string | null>(null)
    // Inline create has a parent path ('' = root). Null = idle.
    const [creating, setCreating] = useState<{ parent: string } | null>(null)
    const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
    const [sectionCollapsed, setSectionCollapsed] = useState(false)
    const hoverCard = useHoverCard()

    const rows = useMemo(
        () => (sectionCollapsed ? [] : flattenVisible(files, expandedDirs)),
        [files, expandedDirs, sectionCollapsed]
    )

    // Selection follows activeFile so opening a file from elsewhere highlights
    // it. Adjust-state-during-render (guarded by a previous-value comparison)
    // instead of an effect, so the highlight lands in the same paint.
    const [prevActiveFile, setPrevActiveFile] = useState(activeFile)
    if (activeFile !== prevActiveFile) {
        setPrevActiveFile(activeFile)
        if (activeFile) setFocusedPath(activeFile)
    }

    // Reveal the focused row the way VS Code's list does: scroll vertically
    // by the smallest amount that shows the whole row, and leave the
    // horizontal offset alone so arrow-key navigation never jumps sideways.
    useLayoutEffect(() => {
        const tree = treeRef.current
        const row = tree?.querySelector<HTMLElement>('.vsx-row.focused')
        if (!tree || !row) return
        const top = row.getBoundingClientRect().top - tree.getBoundingClientRect().top
        const bottom = top + row.offsetHeight
        if (top < 0) tree.scrollTop += top
        else if (bottom > tree.clientHeight) tree.scrollTop += bottom - tree.clientHeight
    }, [focusedPath])

    // ── Row actions ───────────────────────────────────────────────

    const openOrToggle = useCallback((node: VFSNode) => {
        if (node.isDirectory) {
            toggleDir(node.path)
        } else if (instance.workspace.isAsset(node.path)) {
            setPreviewPath(node.path)
        } else {
            setActiveFile(node.path, instance.workspace.readFile(node.path))
            showEditor()
        }
        setFocusedPath(node.path)
    }, [instance, toggleDir, setActiveFile, showEditor])

    const handleRename = useCallback((node: VFSNode, name: string) => {
        if (readOnly) return
        const parent = node.path.substring(0, node.path.lastIndexOf('/'))
        try {
            const newPath = normalizePublicWorkspacePath(`${parent}/${name}`)
            if (newPath !== node.path && instance.workspace.fileExists(newPath)) throw new Error('A file or folder with that name already exists. Choose another name.')
            if (newPath !== node.path) {
                instance.workspace.renameLocal(node.path, newPath)
                host?.events?.emit('file_rename', { from: node.path, to: newPath })
            }
        } catch (error) {
            setError(error instanceof Error ? error.message : 'Could not rename this file. Try another name.')
            return
        }
        setError(null)
        setRenamingPath(null)
        treeRef.current?.focus()
    }, [host, instance, readOnly])

    const handleDelete = useCallback((node: VFSNode) => {
        if (readOnly) return
        try {
            const snapshot = instance.workspace.snapshot()
            const backup = Object.fromEntries(Object.entries(snapshot).filter(([path]) => path === node.path || path.startsWith(`${node.path}/`)))
            const assets = instance.workspace.documentSnapshot().assets.filter((asset) => asset.path === node.path || asset.path.startsWith(`${node.path}/`))
            instance.workspace.deleteLocal(node.path)
            setDeleted({ path: node.path, files: backup, assets, active: activeFile })
            setError(null)
            host?.events?.emit('file_delete', { path: node.path })
        } catch (error) {
            setError(error instanceof Error ? error.message : 'Could not delete this file. Try again.')
        }
    }, [host, instance, readOnly, activeFile])

    const handleCreate = useCallback((parent: string, name: string) => {
        if (!canCreate) return
        const base = parent || ROOT
        try {
            const newPath = normalizePublicWorkspacePath(`${base}/${name}`)
            if (instance.workspace.fileExists(newPath)) throw new Error('A file or folder with that name already exists. Choose another name.')
            {
                instance.workspace.createFileLocal(newPath, '')
                host?.events?.emit('file_create', { path: newPath, kind: 'file' })
                setActiveFile(newPath, '')
            }
        } catch (error) {
            setError(error instanceof Error ? error.message : 'Could not create this file. Try another name.')
            return
        }
        setError(null)
        if (parent) expandDir(parent)
        setCreating(null)
        treeRef.current?.focus()
    }, [host, expandDir, instance, canCreate, setActiveFile])

    const startCreate = useCallback((parent: string) => {
        if (!canCreate) return
        setSectionCollapsed(false)
        if (parent) expandDir(parent)
        setError(null)
        setCreating({ parent })
    }, [expandDir, canCreate])

    // ── Context menu ──────────────────────────────────────────────

    const upload = async (source: readonly File[] | DataTransfer, folder: string) => {
        if (!canCreate || uploadAbort.current) return
        const abort = new AbortController()
        uploadAbort.current = abort
        setUploading(true)
        setError(null)
        try {
            const paths = await instance.workspace.uploadFilesLocal(source, folder, abort.signal)
            if (abort.signal.aborted || !paths.length) return
            setSectionCollapsed(false)
            // Reveal the first new file without moving focus away from an open editor.
            for (let parent = paths[0].slice(0, paths[0].lastIndexOf('/')); parent !== ROOT; parent = parent.slice(0, parent.lastIndexOf('/'))) {
                expandDir(parent)
            }
            setFocusedPath(paths[0])
            for (const path of paths) host?.events?.emit('file_create', { path, kind: 'file' })
        } catch (reason) {
            if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : 'Could not upload files.')
        } finally {
            uploadAbort.current = undefined
            if (!abort.signal.aborted) setUploading(false)
        }
    }

    const createItems = (folder: string): MenuItem[] => canCreate ? [
        { kind: 'item', label: 'New File…', onClick: () => startCreate(folder === ROOT ? '' : folder) },
        { kind: 'item', label: 'Upload Files…', onClick: () => {
            uploadFolder.current = folder
            fileInput.current?.click()
        } },
    ] : []

    const destination = (event: React.DragEvent) =>
        (event.target as Element).closest<HTMLElement>('[data-upload-folder]')?.dataset.uploadFolder ?? ROOT

    const dragOver = (event: React.DragEvent) => {
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        event.stopPropagation()
        const allowed = canCreate && !uploadAbort.current
        event.dataTransfer.dropEffect = allowed ? 'copy' : 'none'
        setDropFolder(allowed ? destination(event) : null)
    }

    const showRowMenu = (e: Pick<React.MouseEvent, 'preventDefault' | 'stopPropagation' | 'clientX' | 'clientY'>, node: VFSNode) => {
        e.preventDefault()
        e.stopPropagation()
        setFocusedPath(node.path)
        if (readOnly) return
        const parent = node.isDirectory ? node.path : node.path.substring(0, node.path.lastIndexOf('/'))
        setMenu({
            x: e.clientX,
            y: e.clientY,
            items: [
                ...createItems(parent),
                ...(canCreate ? [{ kind: 'separator' } as const] : []),
                { kind: 'item', label: 'Rename…', onClick: () => setRenamingPath(node.path) },
                { kind: 'item', label: 'Delete', danger: true, onClick: () => handleDelete(node) },
            ],
        })
    }

    const showEmptyAreaMenu = (e: Pick<React.MouseEvent, 'preventDefault' | 'clientX' | 'clientY'>) => {
        e.preventDefault()
        if (!canCreate) return
        setMenu({
            x: e.clientX,
            y: e.clientY,
            items: createItems(ROOT),
        })
    }

    // ── Keyboard nav ──────────────────────────────────────────────

    const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        // Ignore keys that bubbled up from a child input (inline rename /
        // create) — otherwise Backspace in the new-file field deletes the
        // currently focused file in the tree.
        if (e.target !== e.currentTarget) return
        const idx = rows.findIndex((r) => r.node.path === focusedPath)
        const row = rows[idx]
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
            const bounds = e.currentTarget.querySelector('.vsx-row.selected')?.getBoundingClientRect() ?? e.currentTarget.getBoundingClientRect()
            const anchor = { preventDefault: () => e.preventDefault(), stopPropagation: () => e.stopPropagation(), clientX: bounds.left + 20, clientY: bounds.top + 20 }
            if (row) showRowMenu(anchor, row.node)
            else showEmptyAreaMenu(anchor)
            return
        }
        if (rows.length === 0) return
        if (!focusedPath) { setFocusedPath(rows[0].node.path); e.preventDefault(); return }
        if (!row) return
        switch (e.key) {
            case 'Home':
                e.preventDefault(); setFocusedPath(rows[0].node.path); break
            case 'End':
                e.preventDefault(); setFocusedPath(rows[rows.length - 1].node.path); break
            case 'ArrowDown':
                e.preventDefault()
                if (idx < rows.length - 1) setFocusedPath(rows[idx + 1].node.path)
                break
            case 'ArrowUp':
                e.preventDefault()
                if (idx > 0) setFocusedPath(rows[idx - 1].node.path)
                break
            case 'ArrowRight':
                e.preventDefault()
                if (row.node.isDirectory) {
                    if (!expandedDirs.has(row.node.path)) toggleDir(row.node.path)
                    else if (idx < rows.length - 1) setFocusedPath(rows[idx + 1].node.path)
                }
                break
            case 'ArrowLeft':
                e.preventDefault()
                if (row.node.isDirectory && expandedDirs.has(row.node.path)) {
                    toggleDir(row.node.path)
                } else if (row.depth > 0) {
                    for (let i = idx - 1; i >= 0; i--) {
                        if (rows[i].depth === row.depth - 1) {
                            setFocusedPath(rows[i].node.path)
                            break
                        }
                    }
                }
                break
            case 'Enter':
                e.preventDefault()
                openOrToggle(row.node)
                break
            case 'F2':
                e.preventDefault()
                if (readOnly) break
                setRenamingPath(row.node.path)
                break
            case 'Delete':
            case 'Backspace':
                e.preventDefault()
                if (readOnly) break
                handleDelete(row.node)
                break
        }
    }

    // ── Render rows + interleave the inline-create stub at the right depth ──

    const renderedRows: ReactNode[] = []
    if (canCreate && !sectionCollapsed && creating?.parent === '') {
        renderedRows.push(
            <InlineCreateRow
                key="__create_root"
                depth={0}
                onSubmit={(name) => handleCreate('', name)}
                onCancel={() => setCreating(null)}
            />
        )
    }
    // VS Code brightens the indent guide of the folder that holds the focused
    // item: the folder itself when it is open, otherwise its parent.
    const focusedRow = focusedPath ? rows.find((row) => row.node.path === focusedPath) : undefined
    const activeGuideFolder = !focusedRow ? undefined
        : focusedRow.node.isDirectory && expandedDirs.has(focusedRow.node.path) ? focusedRow.node.path
        : focusedRow.node.path.substring(0, focusedRow.node.path.lastIndexOf('/'))
    const activeGuideDepth = activeGuideFolder === undefined || activeGuideFolder === ROOT ? -1
        : activeGuideFolder.slice(ROOT.length + 1).split('/').length - 1
    for (const row of rows) {
        const expanded = expandedDirs.has(row.node.path)
        const renaming = renamingPath === row.node.path
        const isSelected = focusedPath === row.node.path
        const inActiveFolder = activeGuideDepth >= 0 && row.node.path.startsWith(`${activeGuideFolder}/`)
        renderedRows.push(
            <TreeRow
                key={row.node.path}
                row={row}
                isExpanded={expanded}
                isSelected={isSelected}
                isFocused={isSelected}
                isDropTarget={!!dropFolder && dropFolder !== ROOT && (row.node.path === dropFolder || row.node.path.startsWith(dropFolder + '/'))}
                activeGuide={inActiveFolder ? activeGuideDepth : -1}
                onHover={(element) => hoverCard.show({
                    element,
                    text: row.node.path.replace(`${ROOT}/`, ''),
                    placement: 'right',
                    boundary: treeRef.current,
                })}
                onHoverEnd={hoverCard.hide}
                onClick={() => openOrToggle(row.node)}
                onTwistieClick={(e) => {
                    e.stopPropagation()
                    toggleDir(row.node.path)
                    setFocusedPath(row.node.path)
                }}
                onContextMenu={(e) => showRowMenu(e, row.node)}
                renaming={!readOnly && renaming}
                onRenameSubmit={(name) => handleRename(row.node, name)}
                onRenameCancel={() => setRenamingPath(null)}
            />
        )
        if (
            canCreate && creating &&
            row.node.isDirectory &&
            expanded &&
            creating.parent === row.node.path
        ) {
            renderedRows.push(
                <InlineCreateRow
                    key={`__create_${row.node.path}`}
                    depth={row.depth + 1}
                    onSubmit={(name) => handleCreate(row.node.path, name)}
                    onCancel={() => setCreating(null)}
                />
            )
        }
    }

    return (
        <div className="vscode-explorer" onDragEnter={dragOver} onDragOver={dragOver}
            onDragLeave={event => {
                if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropFolder(null)
            }}
            onDrop={event => {
                if (!event.dataTransfer.types.includes('Files')) return
                event.preventDefault()
                event.stopPropagation()
                setDropFolder(null)
                void upload(event.dataTransfer, destination(event))
            }}>
            <input type="file" hidden multiple aria-label="Upload workspace files" ref={fileInput} onChange={event => {
                const selected = Array.from(event.currentTarget.files ?? [])
                event.currentTarget.value = ''
                if (selected.length) void upload(selected, uploadFolder.current)
            }} />
            {previewPath && <ImageAssetPreview key={previewPath} path={previewPath} workspace={instance.workspace} onClose={() => { setPreviewPath(undefined); treeRef.current?.focus() }} />}
            <input ref={imageInput} type="file" aria-label="Choose image to import" accept="image/png,image/jpeg,image/webp" hidden onChange={(event) => {
                const file = event.currentTarget.files?.[0]
                event.currentTarget.value = ''
                if (!file) return
                const abort = new AbortController()
                importAbort.current = abort
                setImportStage('Checking image…')
                setImporting(true); setError(null)
                void (async () => {
                    if (file.size > DEFAULT_IMAGE_LIMITS.maxEncodedBytes) throw new Error('Images must be 8 MiB or smaller')
                    const bytes = new Uint8Array(await file.arrayBuffer())
                    const { mediaType } = inspectImage(bytes)
                    await createBrowserImageCodec().decode(bytes, mediaType, abort.signal)
                    if (abort.signal.aborted) return
                    setImportStage('Uploading image…')
                    await instance.workspace.importAssetLocal(`/workspace/${file.name}`, bytes, mediaType, abort.signal)
                })().catch((reason: unknown) => { if (importAbort.current === abort && !abort.signal.aborted) setError(reason instanceof Error ? reason.message : 'Could not import image') }).finally(() => { if (importAbort.current === abort) { importAbort.current = undefined; setImporting(false) } })
            }} />
            <div className="vsx-titlebar">
                <span className="vsx-titlebar-label">Explorer</span>
            </div>

            <div className="vsx-section-header" onContextMenu={showEmptyAreaMenu}>
                <button type="button" className="vsx-section-toggle" aria-expanded={!sectionCollapsed}
                    onKeyDown={event => {
                        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
                        const bounds = event.currentTarget.getBoundingClientRect()
                        showEmptyAreaMenu({ preventDefault: () => event.preventDefault(), clientX: bounds.left + 20, clientY: bounds.bottom })
                    }}
                    onClick={() => setSectionCollapsed((v) => !v)}>
                <span className={`vsx-section-twistie${sectionCollapsed ? ' collapsed' : ''}`}>
                    <Codicon name="chevron-down" />
                </span>
                <span className="vsx-section-title">{WORKSPACE_LABEL}</span>
                </button>
                <span className="vsx-section-actions" onClick={(e) => e.stopPropagation()}>
                    {canCreate && (
                        <>
                            {host?.workspace?.initialDocument && host.workspace.assets && host.workspace.assets.capabilities?.import !== false && <button type="button" className="vsx-action-btn" title="Import Image…" aria-label="Import image" disabled={importing} onClick={() => imageInput.current?.click()}><Codicon name="file-media" /></button>}
                            <button
                                className="vsx-action-btn"
                                title="New File…"
                                onClick={() => { setSectionCollapsed(false); startCreate('') }}
                            >
                                <Codicon name="new-file" />
                            </button>
                        </>
                    )}
                    <button
                        className="vsx-action-btn"
                        title="Collapse Folders in Explorer"
                        onClick={(e) => {
                            e.stopPropagation()
                            for (const p of [...expandedDirs]) toggleDir(p)
                        }}
                    >
                        <Codicon name="collapse-all" />
                    </button>
                </span>
            </div>

            {error && <div className="vsx-feedback" role="alert">{error}<button type="button" aria-label="Dismiss file error" onClick={() => setError(null)}>×</button></div>}
            {uploading && <div className="vsx-feedback" role="status">Uploading files…</div>}
            {importing && <div className="vsx-feedback" role="status"><progress aria-label="Image import progress" />{importStage}<button type="button" onClick={() => importAbort.current?.abort()}>Cancel import</button></div>}
            {deleted && <div className="vsx-feedback" role="status">Deleted {deleted.path.split('/').pop()}.
                <button type="button" disabled={restoring} onClick={() => {
                    const restore = deleted
                    setRestoring(true)
                    void (async () => {
                    try {
                        const entries = Object.entries(restore.files)
                        if ([...entries.map(([path]) => path), ...restore.assets.map((asset) => asset.path)].some((path) => instance.workspace.fileExists(path))) throw new Error('A file now uses the deleted name. Rename it before undoing.')
                        if (restore.assets.length) await instance.workspace.restoreAssetsLocal(restore.files, restore.assets)
                        else instance.workspace.restoreFilesLocal(restore.files)
                        if (restore.active && Object.hasOwn(restore.files, restore.active)) setActiveFile(restore.active, restore.files[restore.active])
                        setDeleted((current) => current === restore ? null : current); setError(null)
                    } catch (error) { setError(error instanceof Error ? error.message : 'Could not restore the file.') }
                    finally { setRestoring(false) }
                    })()
                }}>Undo</button>
                <button type="button" aria-label="Dismiss deletion notice" onClick={() => setDeleted(null)}>×</button>
            </div>}
            <div
                ref={treeRef}
                className={`vsx-tree${dropFolder === ROOT ? ' drop-target' : ''}`}
                tabIndex={0}
                onKeyDown={onKeyDown}
                onContextMenu={showEmptyAreaMenu}
                role="tree"
                aria-label="Workspace files"
                aria-activedescendant={focusedPath ? `vsx-${encodeURIComponent(focusedPath)}` : undefined}
            >
                {/* Sized to the widest row so every row, and its hover and
                    selection background, spans the full scrollable width. */}
                <div className="vsx-tree-rows" role="none">
                    {renderedRows}
                </div>
                {!sectionCollapsed && rows.length === 0 && !creating && (
                    <div className="vsx-empty">No files</div>
                )}
            </div>

            {hoverCard.node}
            {menu && (
                <ContextMenu
                    x={menu.x}
                    y={menu.y}
                    items={menu.items}
                    onClose={(restoreFocus) => { setMenu(null); if (restoreFocus) treeRef.current?.focus() }}
                />
            )}
        </div>
    )
}
