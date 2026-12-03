import { expect, test, type Page } from '@playwright/test'
import { expectCleanBrowser, observeBrowserDiagnostics } from './browser-test-helpers'

type ProbeWindow = typeof window & {
  __webIDEWorkspaceProbe?: {
    handle(): {
      snapshot(): { workspace: Record<string, string> }
      ensureFilesOpen(paths: readonly string[], primaryPath?: string): boolean
    } | null
  }
}

const LAST_PATH = '/workspace/util.py'
const FIRST_NAME = 'a_really_long_module_name_for_priority_queue_heap_implementation.py'

async function openOverflowWorkspace(page: Page) {
  await page.setViewportSize({ width: 1280, height: 480 })
  await page.goto('/?workspace-probe=overflow')
  await expect(page.locator('.monaco-editor')).toBeVisible()
  await expect.poll(() => page.evaluate(() =>
    Boolean((window as ProbeWindow).__webIDEWorkspaceProbe?.handle()))).toBe(true)
}

/** Opens every workspace file, in path order, and focuses `primaryPath` last. */
async function openAllFiles(page: Page, primaryPath: string) {
  await page.evaluate((primary) => {
    const handle = (window as ProbeWindow).__webIDEWorkspaceProbe!.handle()!
    handle.ensureFilesOpen(Object.keys(handle.snapshot().workspace).sort(), primary)
  }, primaryPath)
}

test('editor tabs keep their labels, reveal the active tab and scroll with a mouse wheel', async ({ page }) => {
  const diagnostics = observeBrowserDiagnostics(page)
  await openOverflowWorkspace(page)
  const strip = page.getByRole('tablist', { name: 'Open editors' })
  const activeTabIsInView = () => strip.evaluate((element) => {
    const view = element.getBoundingClientRect()
    const tab = element.querySelector('[role="tab"][aria-selected="true"]')!.getBoundingClientRect()
    return tab.left >= view.left - 1 && tab.right <= view.right + 1
  })

  await openAllFiles(page, LAST_PATH)
  await expect(strip.getByRole('tab')).toHaveCount(12)
  await expect(strip.getByRole('tab', { selected: true })).toContainText('util.py')

  // Tabs take the width their label needs instead of shrinking, so the strip
  // overflows and no label is cut off or covered by the close button.
  const layout = await strip.evaluate((element) => ({
    overflow: element.scrollWidth - element.clientWidth,
    tabs: [...element.querySelectorAll<HTMLElement>('[role="tab"]')].map((tab) => {
      const label = tab.querySelector<HTMLElement>('.nova-tab-label')!
      const close = tab.querySelector<HTMLElement>('.nova-tab-close')!
      return {
        labelCut: label.scrollWidth > label.clientWidth,
        labelUnderClose: label.getBoundingClientRect().right > close.getBoundingClientRect().left + 0.5,
      }
    }),
  }))
  expect(layout.overflow).toBeGreaterThan(1000)
  expect(layout.tabs.filter((tab) => tab.labelCut || tab.labelUnderClose)).toEqual([])

  // The last tab was activated, so the strip scrolled all the way to it.
  await expect.poll(activeTabIsInView).toBe(true)
  expect(await strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(1000)

  // Activating the file whose tab is at the other end scrolls back to it.
  await expect(strip.getByRole('tab').first()).toContainText(FIRST_NAME)
  await page.getByRole('tree', { name: 'Workspace files' })
    .getByRole('treeitem', { name: FIRST_NAME, exact: true }).click()
  await expect(strip.getByRole('tab', { selected: true })).toContainText(FIRST_NAME)
  await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBe(0)
  expect(await activeTabIsInView()).toBe(true)

  // A vertical mouse wheel moves the strip sideways, under a 3px slider.
  await strip.hover()
  await page.mouse.wheel(0, 300)
  await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBe(300)
  const slider = page.locator('.nova-tab-scrollbar-slider')
  await expect(slider).toBeVisible()
  await expect(slider).toHaveCSS('height', '3px')
  await page.mouse.wheel(0, -300)
  await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBe(0)

  // The strip keeps its 33px height: the slider overlays it.
  expect(await strip.evaluate((element) => element.getBoundingClientRect().height)).toBe(33)
  expectCleanBrowser(diagnostics)
})

test('keyboard navigation and Delete preserve focus on the selected editor', async ({ page }) => {
  await openOverflowWorkspace(page)
  await openAllFiles(page, LAST_PATH)
  const strip = page.getByRole('tablist', { name: 'Open editors' })
  const selected = strip.getByRole('tab', { selected: true })
  await selected.focus()
  await selected.press('Home')
  await expect(selected).toBeFocused()
  await expect(selected).toHaveText(FIRST_NAME)
  await selected.press('ArrowLeft')
  await expect(selected).toHaveText('util.py')
  await selected.press('Delete')
  await expect(strip.getByRole('tab')).toHaveCount(11)
  await expect(selected).toBeFocused()
  await expect(selected).toHaveAttribute('tabindex', '0')
  await expect(strip.getByRole('tab', { name: 'util.py', exact: true })).toHaveCount(0)
})

test('explorer scrolls sideways instead of truncating names and keeps the focused row in view', async ({ page }) => {
  const diagnostics = observeBrowserDiagnostics(page)
  await openOverflowWorkspace(page)
  const tree = page.getByRole('tree', { name: 'Workspace files' })
  const leaf = tree.getByRole('treeitem', { name: 'leaf_node_file.py', exact: true })

  // Right Arrow expands a folder, then steps into it: walk down the chain.
  await tree.focus()
  await page.keyboard.press('Home')
  for (let step = 0; step < 24 && await leaf.count() === 0; step++) await page.keyboard.press('ArrowRight')
  await expect(leaf).toHaveCount(1)

  const layout = await tree.evaluate((element) => {
    const rows = [...element.querySelectorAll<HTMLElement>('[role="treeitem"]')]
    return {
      horizontalOverflow: element.scrollWidth - element.clientWidth,
      verticalOverflow: element.scrollHeight - element.clientHeight,
      contentWidth: element.scrollWidth,
      rowWidths: [...new Set(rows.map((row) => Math.round(row.getBoundingClientRect().width)))],
      cutLabels: rows.filter((row) => {
        const label = row.querySelector<HTMLElement>('.vsx-label')!
        return label.scrollWidth > label.clientWidth
      }).length,
    }
  })
  expect(layout.horizontalOverflow).toBeGreaterThan(100)
  expect(layout.verticalOverflow).toBeGreaterThan(0)
  expect(layout.cutLabels).toBe(0)
  // Every row spans the widest row (inset 4px a side), so hover and
  // selection fill the width.
  expect(layout.rowWidths).toEqual([layout.contentWidth - 8])
  // Resting on a row shows VS Code's hover card with the full path.
  // (Scrolling dismisses a pending hover, so move again once it is in view.)
  const leafLabel = leaf.locator('.vsx-label')
  await leafLabel.hover()
  const labelBox = (await leafLabel.boundingBox())!
  await page.mouse.move(labelBox.x + 4, labelBox.y + labelBox.height / 2)
  await page.mouse.move(labelBox.x + 8, labelBox.y + labelBox.height / 2)
  await expect(page.getByRole('tooltip').filter({ hasText: 'leaf_node_file.py' })).toHaveText(
    'src/collections/hashing/robin_hood/internal/detail/deeply/nested/folder/leaf_node_file.py',
  )

  // Sideways scrolling reaches the end of the longest name.
  await tree.hover()
  await page.mouse.wheel(layout.horizontalOverflow + 50, 0)
  await expect.poll(() => tree.evaluate((element) => Math.round(element.scrollLeft)))
    .toBe(layout.horizontalOverflow)

  // Keyboard navigation reveals the focused row without moving sideways.
  const focusedRowIsInView = () => tree.evaluate((element) => {
    const view = element.getBoundingClientRect()
    const row = element.querySelector('.vsx-row.focused')!.getBoundingClientRect()
    return row.top >= view.top - 0.5 && row.bottom <= view.top + element.clientHeight + 0.5
  })
  await tree.focus()
  await page.keyboard.press('End')
  await expect(tree.getByRole('treeitem', { name: 'util.py', exact: true })).toHaveAttribute('aria-selected', 'true')
  expect(await focusedRowIsInView()).toBe(true)
  expect(await tree.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await page.keyboard.press('Home')
  expect(await focusedRowIsInView()).toBe(true)
  expect(await tree.evaluate((element) => element.scrollTop)).toBe(0)
  expect(await tree.evaluate((element) => Math.round(element.scrollLeft))).toBe(layout.horizontalOverflow)
  expectCleanBrowser(diagnostics)
})
