# Import IDE component

Import the `WebIDE` React component to add an editor, terminal, C++ execution,
and debugger to your own page. Your application supplies the workspace and can
connect its own saving backend. The component does not require a classroom
service or Firebase.

## Install the released package

The package is distributed through
[web-ide releases](https://github.com/justinvassantachart/web-ide/releases), not
through an npm registry publication. The examples below use `0.7.3`, which
retains the 0.7 testing APIs and breakpoint/rename features while extending the
optional host byte device to Python. The commands download its published
immutable package and verify it against the release's artifact manifest before
installation.
`npm install web-ide` alone does not identify this project.

Run these commands from an existing React/Vite application. React and React DOM
must satisfy `^18.3.0 || ^19.0.0`.

```sh
mkdir -p vendor
curl --fail --location \
  https://github.com/justinvassantachart/web-ide/releases/download/web-ide-v0.7.3/web-ide-0.7.3.tgz \
  --output vendor/web-ide-0.7.3.tgz
curl --fail --location \
  https://github.com/justinvassantachart/web-ide/releases/download/web-ide-v0.7.3/artifact-manifest.json \
  --output vendor/web-ide-0.7.3-manifest.json
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const manifest = JSON.parse(readFileSync('vendor/web-ide-0.7.3-manifest.json', 'utf8'))
assert.equal(manifest.package.version, '0.7.3')
assert.equal(manifest.distribution.repository, 'justinvassantachart/web-ide')
assert.equal(manifest.distribution.intendedTag, 'web-ide-v0.7.3')
const artifact = manifest.distribution.artifact
assert.equal(artifact.fileName, 'web-ide-0.7.3.tgz')
const bytes = readFileSync('vendor/web-ide-0.7.3.tgz')
assert.equal(bytes.length, artifact.size)
assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256)
assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), artifact.sha512Integrity)
console.log('Verified WebIDE 0.7.3 package bytes')
JS
npm install --save-exact ./vendor/web-ide-0.7.3.tgz
npm install --save-dev vite-plugin-wasm buffer@6.0.3 events@3.3.0 path-browserify@1.0.1 process@0.11.10 stream-browserify@3.0.0
```

Continue only after the verification command succeeds. Commit the tarball and
lockfile, or use the same immutable release asset in your dependency workflow.
The release includes its package checksum, source archive, dependency inventory,
and validation records. Its existing release bytes are unchanged by later
source or documentation commits.

For a complete source example without an existing application, follow
[Self-hosting](self-hosting.md). Its workspace dependency already resolves the
local library.

## Configure the browser build

Use the complete [example Vite configuration](../examples/basic/vite.config.ts)
as a starting point. It includes:

- `@vitejs/plugin-react` and `vite-plugin-wasm`.
- Browser aliases for `node:buffer`, `node:events`, `node:path`, and `node:stream`.
- React/React DOM deduplication, ES-module workers, and an `esnext` build target.
- `optimizeDeps: { exclude: ['debugger-sh'] }` for the runtime dependency.
- Browser isolation headers on development and preview responses.

The application performs the final bundle. Copying only the React component
without this build configuration is insufficient for the bundled WebAssembly
runtime. Production hosting must also send the isolation headers described in
[Self-hosting](self-hosting.md#use-another-static-host).

## Add the C++ workbench

Place this code in your React entry point. `index.html` must contain
`<div id="root"></div>`.

```tsx
import { createRoot } from 'react-dom/client'
import {
  WebIDE,
  WebIDEHostProvider,
  initWebIDETheme,
  type WebIDEConfiguration,
  type WebIDEHost,
} from 'web-ide'
import { cppRuntimePlugin } from 'web-ide/runtimes'
import { coreWorkbenchPlugin } from 'web-ide/plugins'
import { cppTestingPlugin, testingPlugin } from 'web-ide/testing'
import 'web-ide/styles.css'

const configuration: WebIDEConfiguration = {
  brand: 'web-ide',
  runtimeProvider: 'web-ide.runtime.cpp',
  testProvider: 'web-ide.testing.cpp',
  plugins: [
    cppRuntimePlugin,
    cppTestingPlugin,
    coreWorkbenchPlugin,
    testingPlugin,
  ],
}

const host: WebIDEHost = {
  workspace: {
    id: 'my-cpp-workspace-v1',
    localCache: 'opfs',
    initialFiles: {
      '/workspace/main.cpp': [
        '#include <iostream>',
        '',
        'int main() {',
        '    int value = 21;',
        '    std::cout << value * 2 << "\\n";',
        '    return 0;',
        '}',
      ].join('\n'),
    },
  },
}

initWebIDETheme()
createRoot(document.getElementById('root')!).render(
  <WebIDEHostProvider host={host}>
    <div style={{ width: '100%', height: '80vh', minHeight: 480 }}>
      <WebIDE configuration={configuration} />
    </div>
  </WebIDEHostProvider>,
)
```

Click **Run** to print `42`. Set a breakpoint beside `int value = 21;`, then
click **Debug** and **Step Over** to inspect the variable. Use multiple entries
in `initialFiles` for a multi-file program. Canonical visible source paths start
with `/workspace/`.

The component needs a container with a defined height. Keep the workspace ID
stable for the same learner/activity. Change it when selecting a different
workspace. `initialFiles` seed a new workspace; they do not overwrite an
existing browser-local workspace. Use `localCache: 'memory'` for a disposable
example that starts fresh each time it is mounted.

## Start with a breakpoint

In 0.7.1 or later, add `initialBreakpoints` to `workspace` to put a default
breakpoint on the first executable statement of the example above:

```tsx
const hostWithBreakpoint: WebIDEHost = {
  workspace: {
    ...host.workspace!,
    initialBreakpoints: { '/workspace/main.cpp': [4] },
  },
}
```

Pass `hostWithBreakpoint` to `WebIDEHostProvider`. Line numbers are one-based
and must exist in the seeded files. The learner can then click **Debug** without
first adding a breakpoint.

Defaults apply to a newly seeded workspace. Opting in also saves subsequent
breakpoint choices in browser storage by workspace ID, so removing the default
keeps it removed after a reload. Existing saved workspaces without a breakpoint
record start empty. Use a new workspace ID when intentionally creating a new
activity. `localCache: 'memory'` applies the defaults per mount and does not
persist changes. Concurrent IDE components keep their breakpoint state separate.

## Save workspace files

Browser-local storage is useful for return visits. To save to your own service,
provide an `IDEWorkspacePersistence` adapter:

```tsx
import type { IDEWorkspacePersistence, WebIDEHost } from 'web-ide'

const persistence: IDEWorkspacePersistence = {
  async save(files, context) {
    const response = await fetch('/api/workspace', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: context.workspaceId,
        revision: context.revision,
        files,
      }),
    })
    if (!response.ok) throw new Error('Workspace save failed')
  },
}

const savedHost: WebIDEHost = {
  workspace: {
    id: 'learner-42-exercise-1',
    initialFiles: loadedFiles,
    persistence,
  },
}
```

Here `loadedFiles` is the `WorkspaceFiles` map your application fetched before
mounting the component, and `/api/workspace` is an endpoint you implement.
Your server owns authentication, authorization, storage, and version-conflict
handling. The example `revision` is monotonic within a component mount, not a
global database version.

Adapters may also implement `flush` and `dispose`. Use the public instance
handle's awaited close lifecycle before replacing or navigating away from a
workspace when your app must wait for saving. See
[Awaited host workspace close](../README.md#awaited-host-workspace-close) and the
[host contract](../src/web-ide/contracts/host.ts) for the complete API.

## Upload workspace files

Right-click a folder or blank space in Explorer and choose **Upload Files…** to
pick one or more UTF-8 files. Dropping files or folders from the desktop onto
Explorer uses the highlighted destination. Dropping onto a file adds siblings.
The workspace stores files and derives directories from their paths, so empty
directories are omitted.

A host upload button can pass its picker selection to
`await handle.workspace.uploadFiles(Array.from(input.files), targetFolder)`.
The destination defaults to `/workspace`. The result contains the created
paths. Each batch commits in one local-user transaction and keeps existing
files intact. Workspace uploads support up to 500 files, 2 MiB per text file
and 20 MiB of text across the workspace. A rejected batch leaves the files
available for a corrected selection.

Set `workspace.allowFileCreation` to `false` to disable creation and its
Explorer actions. The existing `workspace.readOnly` and per-path
`workspace.mutationPolicy` also apply to picker and drop imports.

## Add optional language tools

For C++ completion, diagnostics, hover, and navigation, add
`cppLanguageToolingPlugin` from `web-ide/language-tools` to `plugins` and set
`languageToolingProvider: 'web-ide.language-tooling.cpp'`. The language service is
optional and has its own worker and asset downloads; execution does not depend
on enabling it.

Starting in 0.7.1, this provider also supports **Rename Symbol**. Turn on
**Enable clangd (reloads)** in the IDE settings. For a cross-file rename, open
each relevant source file and header once in the current session and wait for
the language tools to process them. Place the cursor on a symbol and press **F2**, or select
**Rename Symbol** from the editor's context menu.

Rename applies the semantic edits returned by clangd. Files that have never been
opened may be missing from those results, so review the affected files before
continuing. Changes save through the normal workspace path even when an affected
file's tab is closed. The rename respects the host's `readOnly` setting and
`mutationPolicy` and cannot modify another mounted IDE's files. A stale workspace
or an edit to a protected file rejects the returned edits.

See the [package exports](../README.md#package-surface),
[plugin guide](../README.md#bring-your-own-runtime-or-plugin), and
[runnable example](../examples/basic/src/main.tsx) for additional configuration.
