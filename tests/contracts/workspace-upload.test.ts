import { describe, expect, it, vi } from 'vitest'
import { createWorkbenchInstance } from '../../src/web-ide/react/workbench-instance-context'
import { createWebIDEInstanceController } from '../../src/web-ide/core/instance-handle'

async function setup(files = { '/workspace/main.cpp': 'original' }) {
  const instance = createWorkbenchInstance()
  await instance.workspace.initialize({ projectId: 'upload-test', ephemeral: true, initialFiles: files })
  return { workspace: instance.workspace, handle: createWebIDEInstanceController(instance).handle }
}

const source = (name: string, content = 'hello') => new File([content], name)
const relative = (path: string) => Object.defineProperty(source(path.split('/').pop()!), 'webkitRelativePath', { value: path })

describe('browser workspace uploads', () => {
  it('adds a picker batch atomically as local-user creates, preserving the live editor', async () => {
    const { workspace, handle } = await setup()
    const listener = vi.fn()
    const pending = handle.workspace.uploadFiles([source('readme', 'hello\r\n'), relative('data/blank')])
    workspace.writeLocal('/workspace/main.cpp', 'unsaved edits')
    workspace.subscribe(listener)
    expect(await pending).toEqual(['/workspace/readme', '/workspace/data/blank'])
    expect(listener).toHaveBeenCalledOnce()
    expect(listener.mock.calls[0][0]).toMatchObject({
      origin: { kind: 'local-user' },
      operations: [{ op: 'create', path: '/workspace/readme', text: 'hello\n' }, { op: 'create', path: '/workspace/data/blank' }],
    })
    expect(workspace.snapshot()['/workspace/main.cpp']).toBe('unsaved edits')
  })

  it.each([
    [source('main.cpp'), /already exists/],
    [new File([new Uint8Array([0xff])], 'binary'), /UTF-8/],
    [source('binary', 'text\0bytes'), /UTF-8/],
    [relative('../outside'), /traversal/],
    [source('other.cpp', 'x'.repeat(2 * 1024 * 1024 + 1)), /2 MiB/],
  ])('leaves the whole workspace intact on an invalid or conflicting input', async (file, error) => {
    const { handle } = await setup()
    const before = handle.workspace.revision()
    await expect(handle.workspace.uploadFiles([source('ok.cpp'), file])).rejects.toThrow(error)
    expect(handle.workspace.revision()).toBe(before)
    expect(handle.persistedFiles()).toEqual({ '/workspace/main.cpp': 'original' })
  })

  it('rejects normalized duplicates, file-folder collisions, and unavailable destinations', async () => {
    const { handle } = await setup()
    await expect(handle.workspace.uploadFiles([source('café'), source('cafe\u0301')])).rejects.toThrow(/More than one/)
    await expect(handle.workspace.uploadFiles([source('dir'), relative('dir/file')])).rejects.toThrow()
    await expect(handle.workspace.uploadFiles([source('file')], '/workspace/missing')).rejects.toThrow(/folder/)
    expect(handle.persistedFiles()).toEqual({ '/workspace/main.cpp': 'original' })
  })

  it('rechecks file permissions, collisions and cumulative limits at commit', async () => {
    const { workspace, handle } = await setup()
    const upload = () => handle.workspace.uploadFiles([source('ok'), source('private')])
    const denied = upload()
    workspace.setLocalMutationPolicy(false, ({ path }) => path !== '/workspace/private')
    await expect(denied).rejects.toThrow(/not permitted/)
    workspace.setLocalMutationPolicy(true)
    await expect(upload()).rejects.toThrow(/not permitted/)
    workspace.setLocalMutationPolicy(false, undefined, false)
    await expect(upload()).rejects.toThrow(/not permitted/)
    workspace.setLocalMutationPolicy(false)
    const raced = upload()
    workspace.createFileLocal('/workspace/private', 'other upload')
    await expect(raced).rejects.toThrow(/already exists/)
    expect(workspace.fileExists('/workspace/ok')).toBe(false)
    const existing = Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['/workspace/f' + i, 'é'.repeat(1024 * 1024)]))
    workspace.replaceFromRestore(existing)
    await expect(upload()).rejects.toThrow(/over 20 MiB/)
  })

  it('supports a browser exposing only DataTransfer.files and rejects empty directories', async () => {
    const { workspace } = await setup()
    const drop = { files: [source('loose.txt')] } as unknown as DataTransfer
    expect(await workspace.uploadFilesLocal(drop)).toEqual(['/workspace/loose.txt'])
    const empty = { name: 'empty', isDirectory: true, createReader: () => ({ readEntries: (accept: (children: unknown[]) => void) => accept([]) }) }
    const directories = { items: [{ kind: 'file', webkitGetAsEntry: () => empty }], files: [] } as unknown as DataTransfer
    await expect(workspace.uploadFilesLocal(directories)).rejects.toThrow(/contain no files/)
  })

  it('captures the native item list synchronously and reads every directory batch', async () => {
    const { workspace } = await setup()
    const chunks = [
      [{ name: 'first', file: (accept: (f: File) => void) => accept(source('first')) }],
      [{ name: 'next', file: (accept: (f: File) => void) => accept(source('next')) }],
      [],
    ]
    const reader = { readEntries: vi.fn((accept: (children: unknown) => void) => accept(chunks.shift())) }
    const items = [{ kind: 'file', webkitGetAsEntry: () => ({ name: 'data', isDirectory: true, createReader: () => reader }) },
      { kind: 'file', webkitGetAsEntry: () => null, getAsFile: () => source('standalone') }]
    const pending = workspace.uploadFilesLocal({ items, files: [] } as unknown as DataTransfer)
    items.length = 0
    expect(await pending).toEqual(['/workspace/data/first', '/workspace/data/next', '/workspace/standalone'])
    expect(reader.readEntries).toHaveBeenCalledTimes(3)
  })
})
