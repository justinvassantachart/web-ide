/*---------------------------------------------------------------------------------------------
 *  Portions copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See release/licenses/VSCode-0725862-LICENSE.txt.
 *  Adapted from BrowserFileUpload in microsoft/vscode at 078aaa32a05f12922611cbbfc86f57834fffd3b5.
 *--------------------------------------------------------------------------------------------*/

import { normalizeWorkspacePathV1, normalizeWorkspaceTextV1 } from '../public/canonical-contract'

const MAX_FILES = 500
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_BYTES = 20 * 1024 * 1024

type FileEntry = Pick<FileSystemFileEntry, 'name' | 'file'>
type DirectoryEntry = Pick<FileSystemDirectoryEntry, 'name' | 'createReader'>

function pickerEntry(file: File): FileEntry {
  return { name: file.name, file: resolve => resolve(file) }
}

// VS Code's BrowserFileUpload.doUpload snapshots entries before yielding. Native
// DataTransferItems are protected as soon as the drop handler returns.
function captureDrop(transfer: DataTransfer): (FileEntry | DirectoryEntry)[] {
  const entries: (FileEntry | DirectoryEntry)[] = []
  for (const item of transfer.items ?? []) {
    if (item.kind !== 'file') continue
    const entry = item.webkitGetAsEntry?.()
    if (entry?.isDirectory) {
      entries.push(entry as FileSystemDirectoryEntry)
      continue
    }
    // WebKit can provide a file entry whose backing path is unavailable for
    // a browser-originated File. The directly captured File still has its bytes.
    const file = item.getAsFile()
    if (file) entries.push(pickerEntry(file))
    else if (entry?.isFile) entries.push(entry as FileSystemFileEntry)
    else throw new Error('Could not read a dropped file. Try Upload Files… instead.')
  }
  // Older browsers expose the FileList only.
  return entries.length ? entries : Array.from(transfer.files, pickerEntry)
}

function childPath(parent: string, name: string): string {
  if (name.includes('/')) throw new TypeError('A file or folder name cannot contain a slash.')
  return normalizeWorkspacePathV1(`${parent}/${name}`)
}

export async function readBrowserUpload(
  source: readonly File[] | DataTransfer, targetFolder: string, signal?: AbortSignal,
): Promise<Record<string, string>> {
  const selected: { path: string; file: File }[] = []
  let totalBytes = 0

  function add(path: string, file: File) {
    if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} exceeds the 2 MiB text file limit.`)
    totalBytes += file.size
    if (selected.length === MAX_FILES || totalBytes > MAX_TOTAL_BYTES) {
      throw new Error('Choose at most 500 files totaling 20 MiB or less.')
    }
    selected.push({ path, file })
  }

  async function visit(parent: string, entry: FileEntry | DirectoryEntry): Promise<void> {
    signal?.throwIfAborted()
    const path = childPath(parent, entry.name)
    if ('file' in entry) {
      add(path, await new Promise<File>((resolve, reject) => entry.file(resolve, reject)))
      return
    }

    // Port of BrowserFileUpload's directory reader. Browsers can split one
    // directory into many batches; only an empty batch marks the end.
    const dirReader = entry.createReader()
    let done = false
    do {
      const childEntriesChunk = await new Promise<FileSystemEntry[]>((resolve, reject) => dirReader.readEntries(resolve, reject))
      signal?.throwIfAborted()
      if (childEntriesChunk.length > 0) {
        for (const child of childEntriesChunk) await visit(path, child as FileSystemFileEntry | FileSystemDirectoryEntry)
      } else {
        done = true
      }
    } while (!done)
  }

  signal?.throwIfAborted()
  if ('items' in source || 'files' in source) {
    const entries = captureDrop(source as DataTransfer)
    for (const entry of entries) await visit(targetFolder, entry)
    if (entries.length && !selected.length) throw new Error('The dropped folders contain no files.')
  } else {
    for (const file of source) {
      const segments = file.webkitRelativePath ? file.webkitRelativePath.split('/') : [file.name]
      add(segments.reduce(childPath, targetFolder), file)
    }
  }

  const files: Record<string, string> = Object.create(null)
  for (const { path, file } of selected) {
    signal?.throwIfAborted()
    if (Object.hasOwn(files, path)) throw new Error(`More than one file would be uploaded to ${path}.`)
    const buffer = await file.arrayBuffer()
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
      if (text.includes('\0')) throw new Error()
    } catch {
      throw new Error(`${file.name} is not a UTF-8 text file.`)
    }
    files[path] = normalizeWorkspaceTextV1(text)
  }
  return files
}

/** Validate the workspace at commit time, including edits made during file reads. */
export function validateUploadSize(existing: Record<string, string>, incoming: Record<string, string>) {
  const encoder = new TextEncoder()
  let totalBytes = 0
  for (const [path, text] of [...Object.entries(existing), ...Object.entries(incoming)]) {
    const bytes = encoder.encode(text).byteLength
    if (bytes > MAX_FILE_BYTES) throw new Error(`${path} exceeds the 2 MiB text file limit.`)
    totalBytes += bytes
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error('The uploaded files would put this workspace over 20 MiB.')
  }
}
