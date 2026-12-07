# web-ide

This branch prepares the `0.11.0-images.3` staging prerelease for image assignments.
See [Images and workspace documents](docs/images.md) for the shared image service,
binary workspace API and lifecycle rules. The interface changes from
[UI staging preview](docs/ui-staging-preview.md) remain included.

web-ide is a browser IDE component for React applications. It provides a Monaco
editor, virtual workspace, terminal, debugger, typed runtime events, workspace
saving, and plugin APIs. The built-in runtime providers support C++ and Python.

[Try web-ide](https://webide.org) · [Guides](docs/README.md) ·
[Import IDE component](docs/import-ide-component.md) ·
[Releases](https://github.com/justinvassantachart/web-ide/releases)

## Guides

- [Teaching with web-ide](docs/teaching.md): hosted lessons, debugging activities,
  and classroom assignments.
- [Import IDE component](docs/import-ide-component.md): install the released
  package and connect it to your React application.
- [Self-hosting](docs/self-hosting.md): run and deploy the standalone example.

The [hosted website](https://webide.org) provides the linked-list demo, lessons,
and classroom accounts. This repository contains the reusable IDE component and
runnable examples; it does not contain those application services.

## Package distribution

Version 0.11.0-images.3 adds the headless `web-ide/assets` entrypoint and atomic
source-plus-image workspace documents. Python and C++ share the image service and
binary mount contract, with engine `debugger-sh@0.3.15-webide.0.9.0.2`. Historical
stable-release inputs remain configured for 0.10.1; this candidate is delivered
separately as an exact, checksummed staging prerelease.

Version 0.10.1 restored separate observed
referenced objects and pointer edges in the C++ Graph while retaining logical
formatter presentations. Readable pointer targets are observations, not proof
of heap allocation, ownership, size, or liveness. The patch also reports compiler
startup and source-build progress in the terminal. It preserves the 0.10.0
workbench and compiler warming behavior, with the unchanged engine
`debugger-sh@0.3.15-webide.0.9.0.1`.

The most recent published package before this candidate is
[0.10.0](https://github.com/justinvassantachart/web-ide/releases/tag/web-ide-v0.10.0).
A version in source alone does not establish publication or downstream compatibility.
The package remains `private: true` and is not published to the npm registry.
Use the exact release tarball and checksum in the
[import guide](docs/import-ide-component.md). Release assets include the source,
dependency inventory, and validation records; newer source commits do not alter
those published bytes.

Version 0.7.3 extends the existing optional host byte device to Python and
retains the cumulative engine fixes. The exact release passed the production
and packed-consumer gates; see the [accepted scope](docs/python-host-device.md).

Version 0.7.2 recognizes ANSI-colored compiler errors so compilation failures
reach the public runtime failure event before completion. It uses the unchanged
debugger engine and preserves the 0.7 APIs.

Version 0.7.1 preserves the 0.7 APIs and per-instance architecture while adding
optional initial breakpoints, C++ symbol renaming, graph layout improvements,
and an opt-in source retry before Debug execution when cached headers are rejected.

Version 0.7.0 introduced built-in C++ and Python testing with selected-test debugging,
frozen source snapshots, and shared result reporting. Hosts using the earlier
testing-provider API must migrate to Testing V2.
The built-in providers support C/C++ and Python execution and source-level
debugging. The public provider/session API is independent of its underlying
engine. See [Publishing readiness](docs/publishing-readiness.md) for the release
process and [Testing](docs/testing.md) for developer validation requirements.

## Quick start

```tsx
import { createRoot } from 'react-dom/client'
import {
  WebIDE,
  WebIDEHostProvider,
  initWebIDETheme,
  type WebIDEConfiguration,
} from 'web-ide'
import { cppRuntimePlugin } from 'web-ide/runtimes'
import { cppTestingPlugin, testingPlugin } from 'web-ide/testing'
import { cppLanguageToolingPlugin } from 'web-ide/language-tools'
import { coreWorkbenchPlugin } from 'web-ide/plugins'
import 'web-ide/styles.css'

const configuration: WebIDEConfiguration = {
  runtimeProvider: 'web-ide.runtime.cpp',
  languageToolingProvider: 'web-ide.language-tooling.cpp',
  testProvider: 'web-ide.testing.cpp',
  plugins: [
    cppRuntimePlugin,
    cppLanguageToolingPlugin,
    cppTestingPlugin,
    coreWorkbenchPlugin,
    testingPlugin,
  ],
}

initWebIDETheme()
createRoot(document.getElementById('root')!).render(
  <WebIDEHostProvider
    host={{
      workspace: {
        id: 'example-v1',
        initialFiles: { '/workspace/main.cpp': 'int main() { return 0; }' },
      },
    }}
  >
    <div style={{ width: '100vw', height: '100vh' }}>
      <WebIDE configuration={configuration} />
    </div>
  </WebIDEHostProvider>,
)
```

The runnable example is in `examples/basic`.

### Initial breakpoints

Starting in 0.7.1, a host can set `workspace.initialBreakpoints` alongside
`initialFiles`, for example `{ '/workspace/main.cpp': [1] }` for the one-line
program above. Paths identify existing workspace files and line numbers are
one-based. Defaults apply when the workspace is first seeded.

This option also retains the learner's breakpoint changes in browser storage
under the workspace ID, including removal of every default. Existing saved
workspaces with no breakpoint record start empty. With `localCache: 'memory'`,
defaults apply per mount and breakpoint changes are not saved. Each mounted IDE
owns its breakpoint state. See [the component guide](docs/import-ide-component.md#start-with-a-breakpoint)
for a complete example.

The packaged browser runtime providers currently use Debugger.sh internally,
but that implementation name is not part of the public provider/session API.
Because the consuming application performs the final bundle, configure
`vite-plugin-wasm`, the dependency pre-bundling exclusion, an `esnext` build
target, and the narrow browser shims used by the virtual filesystem. Install
exact versions of `buffer@6.0.3`, `events@3.3.0`,
`path-browserify@1.0.1`, `process@0.11.10`, and
`stream-browserify@3.0.0`; a whole-stdlib Node polyfill plugin is neither
required nor recommended. The `esnext` target deliberately keeps the
WebAssembly loader's top-level await for current evergreen browsers and avoids
an unnecessary transform step:

```ts
plugins: [wasm()],
resolve: {
  alias: {
    'node:buffer': 'buffer',
    'node:events': 'events',
    'node:path': 'path-browserify',
    'node:stream': 'stream-browserify',
  },
  dedupe: ['react', 'react-dom'],
},
optimizeDeps: { exclude: ['debugger-sh'] },
worker: { format: 'es', plugins: () => [wasm()] },
build: { target: 'esnext' },
```

See `examples/basic/vite.config.ts` for the complete local configuration,
including the response headers required by the runtime.

## Package surface

- `web-ide` — React component, host provider, runtime/event/plugin contracts,
  and the narrow `WebIDEInstanceHandle` host facade.
- `web-ide/host` — lightweight host provider, hook, and host/event types. This
  subpath is safe to import in Node-side rendering and tests.
- `web-ide/plugins` — optional core workbench and Canvas contributions. It
  retains `testingPlugin` as a compatibility alias.
- `web-ide/runtimes` — optional C/C++ and Python browser runtime providers.
- `web-ide/testing` — the generic Tests UI plus C++ and Python unittest
  testing providers.
- `web-ide/language-tools` — the optional C/C++ clangd provider and its
  preference helpers. Core imports do not load the clangd worker integration.
- `web-ide/styles.css` — compiled workbench styles and Codicon assets.

Internal React contexts, registries, VFS modules, Monaco objects, and Zustand
stores are not package exports. Rendered plugin panels/activities receive only
public runtime, execution, source-presentation, workspace, and panel facades.

## How the pieces fit

| Piece | Owns | Does not own |
| --- | --- | --- |
| Web IDE core | editor, VFS, terminal, workbench layout, typed contracts, registries, lifecycle | a language toolchain, test framework, LMS, lessons, replay, or Karel |
| Runtime provider | one language backend session: prepare files, start/stop, stdin, debug operations, and typed runtime events | workspace persistence, panels, or test-framework parsing |
| Test provider | framework support files, per-run transforms/runner, and translation into generic `TestEvent` values | process execution or the Tests UI |
| Language-tooling provider | optional Monaco language service and its worker/cleanup | program execution |
| Plugin | declarative panels, activities, commands, resources, and any providers it chooses to contribute | private Web IDE stores |
| Host application | composition, workspace identity/persistence, chrome, routing, and application features | Web IDE internals |

The host selects providers by ID and passes their plugins in
`WebIDEConfiguration`. Registration and selection are separate on purpose: a
host may register several implementations but selects exactly one runtime and,
optionally, one test and language-tooling provider for a workbench.

For a Python workbench with the generic Tests UI:

```tsx
import { pythonRuntimePlugin } from 'web-ide/runtimes'
import { pythonTestingPlugin, testingPlugin } from 'web-ide/testing'
import { coreWorkbenchPlugin } from 'web-ide/plugins'

const configuration: WebIDEConfiguration = {
  runtimeProvider: 'web-ide.runtime.python',
  testProvider: 'web-ide.testing.python-unittest',
  plugins: [
    pythonRuntimePlugin,
    pythonTestingPlugin,
    coreWorkbenchPlugin,
    testingPlugin,
  ],
}
```

Python supports line breakpoints, Continue, Step Over, Step Into, Step Out,
call stacks, and expandable variables. Its runtime does not expose the native
address/heap model used by the C/C++ Graph panel, so Graph is hidden by a
capability predicate while Variables remains available. Monaco supplies Python
syntax support without requiring a separate language-tooling backend.

## Initial workbench layout

An application importing the component may provide its initial presentation without
importing workbench state:

```tsx
const configuration: WebIDEConfiguration = {
  runtimeProvider: 'web-ide.runtime.python',
  initialLayout: {
    selectedActivityId: 'example.instructions',
    selectedPanelId: 'example.preview',
    panelColumnPercent: 50,
    panelContentPercent: 85,
  },
  plugins,
}
```

`selectedActivityId` must exactly name an installed activity and opens its
sidebar on the first render, before later user selection takes over.
`selectedPanelId` must exactly name an installed panel that is visible for the
selected runtime. Unknown activities or unknown/initially unavailable panels
reject the configuration; Web IDE does not silently choose another surface.
The contributed-panel column accepts 15–57 percent and occupies the full
height to the right of the editor. The terminal sits below the editor in the
center column. The legacy `panelContentPercent` field now sets the editor's
initial share of that center column (25–90 percent); its remaining height is
the terminal. Omitted fields preserve the persisted sidebar choice, first
visible contribution, 27 percent right-column width, and a 70/30 editor/terminal
split. These are per-mount initial values only: later tab selection and resizing
remain local UI state; sidebar choices retain their established best-effort
persistence.

The single terminal uses VS Code's default Modern light/dark panel colors,
platform monospace font, and Codicons. Its separator supports pointer and
keyboard resizing. Header actions clear output, maximize/restore the panel,
and hide it. The visible Terminal button or Ctrl+backquote reopens it; the
shortcut applies only to the focused workbench. Hiding, maximizing, changing
the theme, and toggling the sidebar retain the mounted terminal and its output.
This is the active program's stdin/stdout terminal, not an operating-system
shell or a collection of terminal sessions. Typed lines go to the program's
buffered stdin, so input typed while it runs is read by its next read. While
the debugger has the program paused it cannot be reading, so typing is ignored
until it resumes; Ctrl+C and Ctrl+L still work.

With the currently validated Python backend, breakpoint edits made while the
program is freely running are queued and applied at the next pause before it
resumes. The backend does not authoritatively relocate breakpoints from blank or
non-executable lines, so Web IDE leaves those gutter markers at the requested
line instead of claiming that they were bound.

Generic runtime workflows that need temporary source stops can use the
optional `RuntimeSession.replaceBreakpointOverlay(owner, breakpoints)` and
`clearBreakpointOverlay(owner)` methods. `RuntimeBreakpointMap` contains
canonical source paths and positive one-based lines. The owner must be a
non-null object and is compared by identity within one session; replacing or
clearing it cannot mutate another workflow's overlay or the editor's gutter
breakpoints. The built-in browser sessions atomically merge the editor set and
all owner overlays, reject the whole update if the provider's merged
configuration quota would be exceeded, and never publish overlay-only lines as
editor breakpoint-validation events. An empty replacement is a clear. The
workflow should clear its owner during stop/unmount cleanup; session disposal
also discards all remaining overlays.

The validated C/C++ backend can add breakpoints during configuration but cannot
replace or remove them safely inside an active debug run. Web IDE therefore
rejects live C/C++ breakpoint edits and restores the existing gutter markers;
stop the run, edit the breakpoints, and start Debug again.

The built-in Python engine reserves runtime `/main.py`. A custom TestProvider
that selects a different entrypoint while the workspace also contains
`main.py` must copy that user file to an ephemeral execution-plan path first.
The bundled unittest provider already performs this staging; host workspace
files are not renamed or deleted.

## Bring your own runtime or plugin

`RuntimeProvider` is the stable boundary around any execution engine, whether
it is a browser library, worker, remote service, or host implementation:

```ts
import type { IDEPlugin, RuntimeProvider } from 'web-ide'

const myRuntimeProvider: RuntimeProvider = {
  id: 'my-app.runtime.python',
  label: 'My Python runtime',
  languageIds: ['python'],
  capabilities: {
    debug: false,
    breakpoints: false,
    stdin: true,
    graphics: false,
  },
  createSession() {
    return new MyPythonRuntimeSession()
  },
}

export const myRuntimePlugin: IDEPlugin = {
  id: 'my-app.runtime.python.plugin',
  contributes: { runtimeProviders: [myRuntimeProvider] },
}
```

`MyPythonRuntimeSession` implements the exported `RuntimeSession` contract. A
new instance receives a copied `RuntimeExecutionPlan` in `prepare`, starts the
backend in `start`, publishes only the typed event channels, stops promptly,
and releases workers/listeners in `dispose`. Custom 0.1 providers remain valid
with the void `stop`/`dispose` methods. Providers that support deterministic
cleanup may additionally expose `waitForSettlement`, `stopAndWait`, and
`disposeAndWait`; those methods resolve one `RuntimeOutcome` (`completed`,
`stopped`, or `error`) per start without changing numeric exit events. The
transient-breakpoint overlay methods are additive and optional too, so an
integrating workflow must feature-detect them and fail clearly when they are a
required capability. The session never receives React stores or host
credentials. See
`src/web-ide/contracts/runtime.ts` and the contract tests under
`tests/contracts` for the exact lifecycle.

The built-in C/C++ and Python sessions expose optional `registerHostDevice(opener)` for
engines with a public `hostDevice` byte transport. The exported
`RuntimeHostDevice` and `RuntimeHostDeviceOpener` types are structural: the device
provides an abort signal, `onData(listener)` returning an unsubscribe function,
and `write(Uint8Array)` returning a promise. Await each write before starting
another. The opener is synchronous and may return a cleanup function; the engine
opens and cleans it up separately for every run. Hosts own byte framing and rendering.

Register at most one opener on an idle session. Disposing its registration removes
it from future runs; an active run keeps its captured opener until it ends or is
stopped. Session disposal stops and awaits active run cleanup. The byte device
is separate from terminal stdin/stdout and supports both Run and Debug. Engines
without the device fail explicitly when loaded; omitting the registration
preserves the existing run path.

Rendered panels and sidebar activities receive one `IDEExecutionController`
using the same prepare/start/stop/restart path as toolbar commands. Its
`stop()` return remains compatible with synchronous callers and is awaitable
when the selected session supplies settled termination. The same component gets
an owner-bound source facade. One mount-owned coordinator is shared by toolbar,
panel, and hotkey controllers. Awaited stop/restart invalidate and drain any
pending test-provider or runtime preparation, so a cancelled pipeline cannot
start after it reports settlement:

```tsx
const activity: IDEActivityContribution = {
  id: 'example.trace',
  title: 'Trace',
  icon: 'debug-alt-small',
  component: ({ execution, source }) => (
    <>
      <button onClick={() => void execution.start('debug')}>Start</button>
      <button onClick={() => void execution.stop()}>Stop</button>
      <button onClick={() => {
        const location = { path: '/workspace/main.py', line: 4 } as const
        source.replaceDecorations([{ ...location, kind: 'historical' }])
        source.reveal(location)
      }}>
        Show recorded line
      </button>
    </>
  ),
}
```

Source locations must be canonical visible `/workspace` files with valid
one-based line/column bounds. Decorations use only the generic `current`,
`historical`, and `error` meanings, replace atomically per owner, and are
removed automatically when that rendered contribution unmounts. The facade
never exposes editor models, arbitrary CSS/HTML, private debug history, or
another owner's state.

Generic debug variables do not need to invent native memory. `VariableNode`
address/size/pointer fields and `StackFrame.sp` are optional; provide them only
when they are real. Set `memoryVisualization: false` when a debugger cannot
drive Graph. The field is additive for older custom providers: omitting it keeps
the legacy debug-and-Graph composition.

## Testing providers

Testing is a workbench workflow, not a runtime mode. A `TestProvider` receives
an immutable workspace snapshot and returns an ephemeral `RuntimeExecutionPlan`
plus a fresh output parser. The runtime session sees only prepared files, an
optional entrypoint, and ordinary `run`/`debug` execution. The parser translates
framework-specific output into public structured `TestEvent` values consumed by
the optional generic Tests panel.

`cppTestingPlugin` preserves Nova's `nova_test.h`, `STUDENT_TEST`, and
`EXPECT_EQUALS` behavior. It supplies the header and implementation for Tests
or when ordinary C++ source references `nova_test.h`; unrelated Run
and Debug commands do not pay for an extra test-framework compilation. Tests
also add a copied hidden-main transform and synthetic runner.
`pythonTestingPlugin` supplies an ephemeral standard-library `unittest`
discovery runner. Neither provider writes generated files to the workspace,
local cache, explorer, or host persistence.

Hosts may set `configuration.testProvider` explicitly. When it is omitted, Web
IDE selects a provider only if exactly one registered provider supports a
language exposed by the selected runtime; ambiguous matches leave testing
unavailable until the host chooses one.

Test providers may expose ephemeral `editorSupportFiles`. The selected language
tooling provider can index those declarations without adding them to the VFS,
file explorer, host snapshot, or persistence. The C++ provider uses this seam to
offer completion for `STUDENT_TEST` and `EXPECT_EQUALS` from `nova_test.h`.

## Language tooling providers

Language tooling is optional and selected independently from execution and
testing. A host opts into the packaged C/C++ backend by registering
`cppLanguageToolingPlugin` and setting `languageToolingProvider` to
`web-ide.language-tooling.cpp`. A selected provider must share at least one
language ID with the selected runtime; mismatches fail fast as configuration
errors. Omitting both leaves Monaco usable with its built-in syntax support;
editor focus, the status bar, and settings remain safe for Python, Karel, or
custom runtimes without a language backend.

The C/C++ provider preserves lazy startup, completion, hover, signatures,
definitions, symbols, diagnostics, and the existing clangd preference. Starting
in 0.7.1, **Rename Symbol** (F2) can update references across C/C++ workspace files.
Turn on **Enable clangd (reloads)** in the IDE settings, open each relevant source
file and header once in the current session, and wait for the language tools.
Rename applies the semantic edits returned by clangd; files that have never been opened
may be missing from its results.

Changes use the workspace's normal saving path, including affected files whose
tabs are closed, and respect `readOnly` and `mutationPolicy`. Other IDE instances
are unaffected.

A read-only workspace disables backend startup. Provider effects own the worker,
Monaco registrations, workspace synchronization, diagnostics, and teardown.

## Host-created plugins are first class

Any consuming application can create, own, register, omit, or replace a plugin:

```tsx
import type { IDEPlugin } from 'web-ide'

export const notesPlugin: IDEPlugin = {
  id: 'my-app.notes',
  contributes: {
    activities: [{
      id: 'my-app.notes.activity',
      title: 'Notes',
      icon: 'note',
      component: ({ workspace }) => (
        <pre>{Object.keys(workspace.snapshot()).join('\n')}</pre>
      ),
    }],
    resources: [{
      id: 'my-app.notes.seed',
      files: { '/activity/readme.txt': 'Host-owned plugin resource' },
    }, {
      id: 'my-app.notes.runtime-support',
      scope: 'execution-only',
      files: () => ({
        '/current-settings.json': JSON.stringify(readCurrentSettings()),
      }),
    }],
  },
  activate(context) {
    if (context.runtime) {
      context.register(context.runtime.events.stdout.subscribe(console.log))
    }
  },
}
```

An omitted resource scope keeps the existing editable `/workspace` seed
behavior. `execution-only` files are copied under `/sysroot` for each runtime
plan, do not enter the VFS, explorer, host snapshot, or persistence, and may use
a synchronous callback that is evaluated exactly once per prepare. The runtime
rejects unsafe paths, non-string bytes, exact execution-plan overlap, and any
`/workspace`/`/sysroot` pair that would flatten to the same engine path. This is
an ownership and presentation boundary, not a confidentiality boundary:
executing browser code may still read or print support resources.

Every workspace, execution-resource, runtime-plan, entrypoint, breakpoint, and
source-presentation path uses the same VFS limit: after NFC normalization, the
absolute `/workspace/...` or `/sysroot/...` path may contain at most 1,024
Unicode code points. The built-in boundaries accept legacy relative file keys,
but validate the fully scoped path and the complete input before updating the
VFS, runtime file tree, breakpoint model, or presentation snapshot. A path of
exactly 1,024 code points is valid; 1,025 is rejected.

## Awaited host workspace close

Attach a ref when navigation must wait for persistence:

```tsx
import { createRef } from 'react'
import type { WebIDEInstanceHandle } from 'web-ide'

const ideRef = createRef<WebIDEInstanceHandle>()

<WebIDE ref={ideRef} configuration={configuration} />

// The host may offer this projection as an authorized local export.
const files = ideRef.current?.persistedFiles()
await ideRef.current?.flushWorkspace()
await ideRef.current?.close()
```

`persistedFiles` returns only the copied `/workspace` plane. `flushWorkspace`
saves that projection and waits for the host adapter. `close` saves, flushes,
and only then disposes persistence. A save or flush failure rejects without
disposing the adapter, so the host can keep navigation blocked and retry. A
React unmount still performs best-effort legacy cleanup to avoid leaking an
adapter when the host cannot await.

Karel is deliberately not present in this repository. The separately
maintained `@web-ide/karel` companion lives in the local sibling
`../web-ide-karel` repository. It consumes this same public plugin API, owns its
panel/Python library/world/protocol, and is supplied by the host. It does not
provide or import a Python interpreter; the host composes it with any selected
Python runtime provider. Web IDE does not maintain a closed plugin catalog.

Python 2D graphics follow the same model. The separately maintained
`@web-ide/python-graphics` companion (sibling `../web-ide-python-graphics`
repository) contributes a Graphics panel and a `graphics` Python library over
the public `registerHostDevice` byte device and execution-only resources. It
owns its protocol, renderer, and Python helper, is verified against exact
web-ide release tarballs, and is composed by the host alongside the built-in
Python runtime provider.

## Local development

The library's consumer runtime supports Node `^20.19.0` or `>=22.12.0`,
matching Vite. Repository development also runs ESLint 10, which requires
Node `^20.19.0`, `^22.13.0`, or `>=24.0.0`. Release checks use Node
`24.11.1` and npm `11.6.2`.

```sh
npm install
npm run validate
npm run dev
```

`npm run validate` checks lint, types, the unit/integration suite, the library
and example builds, package contents, and a fresh consumer that installs the
packed tarball from its committed lockfile without source aliases or sibling
imports. Before installation, it copies the candidate to `web-ide.tgz`, streams
that destination's SHA-512, and requires the exact locked integrity and local
resolution. Its script-disabled clean install uses disposable home, temporary,
cache, and npm-config paths plus an explicit registry and scrubbed build
environment.
The consumer packs current source into an OS temporary directory by default, so
it does not leave a tarball in the repository. Release tooling can validate an
already-built candidate by setting
`WEB_IDE_CANDIDATE_TARBALL` to its absolute path.

Install Chromium once with `npx playwright install chromium`, then run
`npm run test:browser` for the real Python debugger flow or
`npm run test:browser:headed` to watch it. `npm run validate:production` runs
the complete static/package gate followed by the production-build browser test.
See [Testing](docs/testing.md) for suite placement, browser-test rules, and the
required validation matrix for future changes.

For a normal sibling Nova clone, use `"web-ide": "file:../web-ide"`, build Web
IDE first, and add `resolve.dedupe: ['react', 'react-dom']` while locally linked.
The isolated Codex worktree uses an absolute `file:` dependency only for local
verification; that path is not a publishing strategy.

The source license and package version do not themselves complete a release.
See [Publishing readiness](docs/publishing-readiness.md) for candidate,
finalization, immutable-release, and downstream-consumption evidence.

## Browser and runtime requirements

Debugger.sh and the optional clangd provider use WebAssembly and
`SharedArrayBuffer`. A host using either backend must serve IDE pages with:

```text
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

The package cannot set response headers. The basic example configures them for
Vite development and preview. The host is also responsible for compatible CSP,
CORS/CORP, service-worker, authentication, and route policies.

Monaco, Debugger.sh toolchains, and optional clangd assets are online runtime
dependencies today. Web IDE pins Monaco's loader runtime to `0.56.0` on
jsDelivr, matching its reviewed editor API/types; production CSP and availability
policy must admit or self-host that exact asset set. `VITE_CLANGD_WASM_URL` and
`VITE_CLANGD_JS_URL` can point to
host-owned, versioned clangd assets. The public upstream service is only a
best-effort default.

## Current limitations

- Multiple `<WebIDE>` mounts may run concurrently in one JavaScript realm,
  including overlapping canonical paths. Workspaces, stores, subscriptions,
  persistence, runtime/debug state, and internal Monaco model URIs are
  instance-scoped.
- `workspace.readOnly` disables local editor and Explorer mutation while the
  instance-owned external-authority seam can still apply validated updates. It
  remains an application policy rather than an authorization boundary.
- Workspace-scoped resources seed a workspace. Version the workspace ID when a
  plugin resource upgrade must replace browser-local cached content.
- Execution-only resources are non-editable and non-persisted, but they are not
  secret or trusted grading inputs; student code and browser tooling remain an
  untrusted execution boundary.
- C++ and Python run/debug are verified. Python debugging includes line
  breakpoints, stepping, call stacks, and variables; Python does not provide the
  C/C++ native-memory Graph. The separate Karel companion has its own browser
  coverage but is not included in this package. Python unittest execution is
  browser-tested; Rust and end-to-end graphics output remain future
  provider/plugin work.
- The C++ clangd backend still ships in this package, isolated behind the
  opt-in `web-ide/language-tools` subpath rather than independently versioned.

See [Architecture](docs/architecture.md), [Testing](docs/testing.md),
[Nova migration](docs/nova-migration.md), and
[Publishing readiness](docs/publishing-readiness.md).
