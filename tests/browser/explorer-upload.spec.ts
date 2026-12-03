import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test as base, webkit, type Page, type TestInfo } from '@playwright/test'
import type { WebIDEInstanceHandle } from '../../src/web-ide/contracts/instance'
import { expectCleanBrowser, observeBrowserDiagnostics } from './browser-test-helpers'

// WebKit private contexts reject OPFS writes. Exercise reloads with a
// storage-backed WebKit profile, as a returning user would.
const test = base.extend<{ storagePage: Page }>({
  storagePage: async ({ page, browserName, baseURL }, providePage) => {
    if (browserName !== 'webkit') return providePage(page)
    const profile = await mkdtemp(join(tmpdir(), 'explorer-webkit-'))
    try {
      const context = await webkit.launchPersistentContext(profile, { baseURL })
      try { await providePage(await context.newPage()) } finally { await context.close() }
    } finally {
      await rm(profile, { recursive: true, force: true })
    }
  },
})

type ProbeWindow = typeof window & { __webIDEWorkspaceProbe: { handle(): WebIDEInstanceHandle } }

async function attachScreenshot(info: TestInfo, page: Page, filename: string) {
  const path = info.outputPath(filename + '.png')
  await page.screenshot({ path })
  await info.attach(filename, { path, contentType: 'image/png' })
}

test('Explorer picker imports a batch into the selected folder and preserves a colliding file', async ({ storagePage: page }, info) => {
  const diagnostics = observeBrowserDiagnostics(page)
  const workspaceId = `example-upload-host-${randomUUID()}`
  await page.goto(`/?workspace-probe=upload-host&workspace-id=${workspaceId}`)
  const tree = page.getByRole('tree', { name: 'Workspace files' })
  const folder = tree.getByRole('treeitem', { name: 'node', exact: true })
  await folder.click({ button: 'right' })
  const menu = page.getByRole('menu', { name: 'File actions' })
  const item = menu.getByRole('menuitem', { name: 'Upload Files…' })
  await expect(item).toBeVisible()
  await attachScreenshot(info, page, 'explorer-upload-menu')
  const chooser = page.waitForEvent('filechooser')
  await item.click()
  await (await chooser).setFiles([
    { name: 'sum.h', mimeType: 'text/plain', buffer: Buffer.from('int sum();\n') },
    { name: 'sum.cpp', mimeType: 'text/plain', buffer: Buffer.from('int sum(){return 42;}\n') },
  ])
  await expect(tree.getByRole('treeitem', { name: 'sum.h', exact: true })).toBeVisible()
  const snapshot = () => page.evaluate(() => (window as ProbeWindow).__webIDEWorkspaceProbe.handle().persistedFiles())
  expect(await snapshot()).toMatchObject({ '/workspace/node/sum.h': 'int sum();\n', '/workspace/node/sum.cpp': 'int sum(){return 42;}\n' })
  await tree.getByRole('treeitem', { name: 'sum.h', exact: true }).click({ button: 'right' })
  const conflicting = page.waitForEvent('filechooser')
  await item.click()
  await (await conflicting).setFiles([
    { name: 'new.h', mimeType: 'text/plain', buffer: Buffer.from('never committed') },
    { name: 'sum.h', mimeType: 'text/plain', buffer: Buffer.from('overwrite') },
  ])
  await expect(page.getByRole('alert').filter({ hasText: 'already exists' })).toBeVisible()
  expect(await snapshot()).not.toHaveProperty('/workspace/node/new.h')
  await page.getByRole('button', { name: 'Dismiss file error' }).click()
  await tree.focus()
  await page.keyboard.press('Shift+F10')
  await expect(item).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(tree).toBeFocused()
  await page.getByRole('button', { name: 'Workspace', exact: true }).click({ button: 'right' })
  await expect(item).toBeVisible()
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(key =>
    JSON.parse(localStorage.getItem(key) ?? '{}')['/workspace/node/sum.h'], workspaceId)).toBe('int sum();\n')
  await page.reload()
  await expect.poll(() => page.evaluate(() =>
    (window as ProbeWindow).__webIDEWorkspaceProbe?.handle()?.persistedFiles()['/workspace/node/sum.h']),
  { timeout: 15_000 }).toBe('int sum();\n')
  const restoredFolder = tree.getByRole('treeitem', { name: 'node', exact: true })
  if (await restoredFolder.getAttribute('aria-expanded') !== 'true') await restoredFolder.click()
  await expect(tree.getByRole('treeitem', { name: 'sum.h' })).toBeVisible()
  expect((await snapshot())['/workspace/node/sum.h']).toBe('int sum();\n')
  expectCleanBrowser(diagnostics)
})

test('the normal local save reaches OPFS and reloads on storage-capable browsers', async ({ storagePage: page }) => {
  const workspaceId = `upload-opfs-${randomUUID()}`
  await page.goto(`/?workspace-probe=opfs-hierarchy&workspace-id=${workspaceId}`)
  const capability = await page.evaluate(() => ({
    directory: typeof navigator.storage?.getDirectory,
    writableFile: typeof globalThis.FileSystemFileHandle?.prototype.createWritable,
  }))
  test.skip(capability.directory !== 'function' || capability.writableFile !== 'function',
    `Browser does not expose writable OPFS (directory=${capability.directory}, writableFile=${capability.writableFile}).`)
  await expect(page.getByRole('treeitem', { name: 'node', exact: true })).toBeVisible()
  await page.evaluate(() => (window as ProbeWindow).__webIDEWorkspaceProbe.handle().workspace.uploadFiles(
    [new File(['int sum();\n'], 'sum.h')], '/workspace/node',
  ))
  // Wait for the normal debounced save, without forcing a flush, and check
  // the actual persisted bytes before closing the document.
  await expect.poll(() => page.evaluate(async id => {
    try {
      const root = await navigator.storage.getDirectory()
      const projects = await root.getDirectoryHandle('projects')
      const project = await projects.getDirectoryHandle(id)
      const folder = await project.getDirectoryHandle('node')
      const file = await folder.getFileHandle('sum.h')
      return (await file.getFile()).text()
    } catch (error) {
      return String(error)
    }
  }, workspaceId), { timeout: 15_000 }).toBe('int sum();\n')
  await page.reload()
  await expect.poll(() => page.evaluate(() =>
    (window as ProbeWindow).__webIDEWorkspaceProbe?.handle()?.persistedFiles()['/workspace/node/sum.h']),
  { timeout: 15_000 }).toBe('int sum();\n')
})

test('native disk files and recursive directories drop onto a file’s parent or the workspace root', async ({ page, browserName }, info) => {
  test.skip(browserName !== 'chromium', 'Native disk drags use the Chromium DevTools Protocol')
  const diagnostics = observeBrowserDiagnostics(page)
  await page.goto('/?workspace-probe=opfs-hierarchy')
  const tree = page.getByRole('tree', { name: 'Workspace files' })
  const folder = tree.getByRole('treeitem', { name: 'node', exact: true })
  await folder.click()
  const child = tree.getByRole('treeitem', { name: 'child.cpp' })
  const dir = await mkdtemp(join(tmpdir(), 'explorer-upload-'))
  const cdp = await page.context().newCDPSession(page)
  try {
    await mkdir(join(dir, 'inputs', 'numbers'), { recursive: true })
    await writeFile(join(dir, 'inputs', 'numbers', 'example.txt'), '42\n')
    await writeFile(join(dir, 'notes.txt'), 'explain\n')
    const box = (await child.boundingBox())!
    const payload = { x: box.x + 30, y: box.y + box.height / 2, data: { items: [], files: [join(dir, 'inputs'), join(dir, 'notes.txt')], dragOperationsMask: 1 } }
    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...payload })
    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...payload })
    await expect(folder).toHaveClass(/drop-target/)
    await expect(folder).toHaveCSS('background-color', await child.evaluate(node => getComputedStyle(node).backgroundColor))
    await attachScreenshot(info, page, 'explorer-native-drop-target')
    await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...payload })
    await expect(tree.getByRole('treeitem', { name: 'notes.txt' })).toBeVisible()
    await expect(folder).not.toHaveClass(/drop-target/)
    const snapshot = () => page.evaluate(() => (window as ProbeWindow).__webIDEWorkspaceProbe.handle().persistedFiles())
    expect(await snapshot()).toMatchObject({ '/workspace/node/inputs/numbers/example.txt': '42\n', '/workspace/node/notes.txt': 'explain\n' })
    const root = (await tree.boundingBox())!
    const rootPayload = { x: root.x + 18, y: root.y + root.height - 15, data: { items: [], files: [join(dir, 'notes.txt')], dragOperationsMask: 1 } }
    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...rootPayload })
    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...rootPayload })
    await expect(tree).toHaveClass(/drop-target/)
    await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...rootPayload })
    await expect.poll(snapshot).toMatchObject({ '/workspace/notes.txt': 'explain\n' })
    await attachScreenshot(info, page, 'explorer-imported-files')
    expectCleanBrowser(diagnostics)
  } finally {
    await cdp.detach()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a file drop without a native filesystem entry uses the browser File object', async ({ page }) => {
  await page.goto('/?workspace-probe=overflow')
  const tree = page.getByRole('tree', { name: 'Workspace files' })
  await expect(tree.getByRole('treeitem').first()).toBeVisible()
  await tree.evaluate(element => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(['print(42)'], 'dropped.py', { type: 'text/plain' }))
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }))
  })
  await expect(tree.getByRole('treeitem', { name: 'dropped.py' })).toBeVisible()
  expect(await page.evaluate(() => (window as ProbeWindow).__webIDEWorkspaceProbe.handle().persistedFiles()['/workspace/dropped.py'])).toBe('print(42)')
})
