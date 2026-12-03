import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const engineCreate = vi.hoisted(() =>
  vi.fn<(language: string) => Promise<unknown>>(),
)

vi.mock('debugger-sh', () => ({
  Engine: { create: engineCreate },
}))

import {
  cppRuntimeProvider,
  pythonRuntimeProvider,
} from '../../src/runtimes/providers'
import type { RuntimeSession } from '../../src/web-ide/contracts/runtime'

const workspacePathAtLimit = `/workspace/${'w'.repeat(1024 - '/workspace/'.length)}`
const workspacePathOverLimit = `${workspacePathAtLimit}w`

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  return {
    promise: new Promise<T>((next) => {
      resolve = next
    }),
    resolve: (value) => resolve(value),
  }
}

class FakeDataStream {
  private readonly listeners = new Set<(chunk: Uint8Array) => void>()

  on(_event: 'data', listener: (chunk: Uint8Array) => void): void {
    this.listeners.add(listener)
  }

  emit(text: string): void {
    const chunk = new TextEncoder().encode(text)
    for (const listener of this.listeners) listener(chunk)
  }
}

class FakeDebugger {
  enabled = true
  filterInternals = false

  on(): void {}

  send(): { success: true } {
    return { success: true }
  }
}

type RunResult =
  | { type: 'completed'; exitCode: number }
  | { type: 'stopped' }

class FakeEngine {
  fs: Record<string, unknown> = {}
  readonly stdout = new FakeDataStream()
  readonly stderr = new FakeDataStream()
  readonly stdin = { write: vi.fn(() => Promise.resolve()) }
  readonly debugger = new FakeDebugger()
  private readonly completion = deferred<RunResult>()

  readonly run = vi.fn(() => this.completion.promise)
  readonly dispose = vi.fn(async () => { this.stop() })
  readonly stop = vi.fn(() => this.completion.resolve({ type: 'stopped' }))

  complete(exitCode = 0): void {
    this.completion.resolve({ type: 'completed', exitCode })
  }
}

const sessions: RuntimeSession[] = []

function createSession(provider: typeof cppRuntimeProvider): RuntimeSession
function createSession(provider: typeof pythonRuntimeProvider): RuntimeSession
function createSession(
  provider: typeof cppRuntimeProvider | typeof pythonRuntimeProvider,
): RuntimeSession {
  const session = provider.createSession()
  sessions.push(session)
  return session
}

beforeEach(() => {
  engineCreate.mockReset()
})

afterEach(() => {
  for (const session of sessions.splice(0).reverse()) session.dispose?.()
})

describe('built-in runtime providers', () => {
  it('publish provider-neutral metadata without loading the engine dependency', () => {
    expect(cppRuntimeProvider).toMatchObject({
      id: 'web-ide.runtime.cpp',
      label: 'C/C++',
      languageIds: ['c', 'cpp'],
      capabilities: {
        debug: true,
        breakpoints: true,
        stdin: true,
        graphics: false,
        memoryVisualization: true,
      },
    })
    expect(pythonRuntimeProvider).toMatchObject({
      id: 'web-ide.runtime.python',
      label: 'Python',
      languageIds: ['python'],
      capabilities: {
        debug: true,
        breakpoints: true,
        stdin: true,
        graphics: false,
        memoryVisualization: false,
      },
    })
    expect(engineCreate).not.toHaveBeenCalled()
  })

  it('creates a fresh isolated session for each mount', () => {
    const first = createSession(cppRuntimeProvider)
    const second = createSession(cppRuntimeProvider)

    expect(first).not.toBe(second)
    expect(first.events).not.toBe(second.events)
    expect(first.events.stdout).not.toBe(second.events.stdout)
    expect(engineCreate).not.toHaveBeenCalled()
  })

  it.each([
    ['run', '\x1b[1m/main.cpp:2:33: \x1b[0m\x1b[1;31merror: \x1b[0mexpected semicolon', '/main.cpp:2:33: error: expected semicolon'],
    ['debug', '\x1b[1mwasm-ld: \x1b[31merror:\x1b[0m undefined symbol: missing', 'wasm-ld: error: undefined symbol: missing'],
    ['run', '\x1b[31m1 error generated.\x1b[0m', '1 error generated.'],
  ] as const)('recognizes colored compiler output in %s without changing terminal output', async (mode, colored, plain) => {
    const engine = new FakeEngine()
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(cppRuntimeProvider)
    const diagnostics = vi.fn()
    const stderr: string[] = []
    const stdout: string[] = []
    session.events.diagnostic.subscribe(diagnostics)
    session.events.stderr.subscribe((text) => stderr.push(text))
    session.events.stdout.subscribe((text) => stdout.push(text))
    await session.prepare({ files: { '/workspace/main.cpp': 'invalid' }, mode })
    const running = session.start({ mode })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))

    // The first terminal escape sequence is split across stream chunks.
    engine.stderr.emit(colored.slice(0, 3))
    engine.stderr.emit(colored.slice(3))
    expect(diagnostics).not.toHaveBeenCalled()
    engine.stderr.emit('\n')
    expect(diagnostics).toHaveBeenCalledExactlyOnceWith({
      message: plain, severity: 'error', phase: 'preparation', mode,
    })
    engine.stderr.emit('1 error generated.\n')
    engine.complete(1)
    await running

    expect(diagnostics).toHaveBeenCalledExactlyOnceWith({
      message: plain, severity: 'error', phase: 'preparation', mode,
    })
    expect(stderr.join('')).toBe(`${colored}\r\n1 error generated.\r\n`)
    expect(stdout.join('')).not.toContain('[build] Finished building')
  })

  it('recognizes a colored final compiler line without a newline before publishing exit', async () => {
    const engine = new FakeEngine()
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(cppRuntimeProvider)
    const events: string[] = []
    session.events.diagnostic.subscribe(() => events.push('diagnostic'))
    session.events.exit.subscribe(() => events.push('exit'))
    await session.prepare({ files: { '/workspace/main.cpp': 'invalid' }, mode: 'run' })
    const running = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    engine.stderr.emit('\x1b[1m/main.cpp:1:1: \x1b[31mfatal error:\x1b[0m missing header')
    engine.complete(1)
    await running
    expect(events).toEqual(['diagnostic', 'exit'])
  })

  it('does not turn colored warnings or user-program stderr into compilation failures', async () => {
    const engine = new FakeEngine()
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(cppRuntimeProvider)
    const diagnostics = vi.fn()
    const output: string[] = []
    session.events.diagnostic.subscribe(diagnostics)
    session.events.stdout.subscribe((text) => output.push(text))
    await session.prepare({ files: { '/workspace/main.cpp': 'int main() {}' }, mode: 'run' })
    const running = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    engine.stderr.emit('\x1b[1m/main.cpp:1:1: \x1b[35mwarning:\x1b[0m unused variable\n')
    engine.stderr.emit('\x1b[31mapplication error: not a compiler diagnostic\x1b[0m\n')
    engine.stdout.emit('Program started\n')
    expect(output.at(-2)).toContain('[build] Finished building main.cpp')
    expect(output.at(-1)).toBe('Program started\r\n')
    engine.stderr.emit('\x1b[1m/main.cpp:1:1: \x1b[31merror:\x1b[0m user text\n')
    engine.complete(1)
    await running
    expect(diagnostics).not.toHaveBeenCalled()
  })

  it('maps a C++ workspace and selects the C engine lazily', async () => {
    const engine = new FakeEngine()
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(cppRuntimeProvider)

    await expect(session.prepare({
      files: {
        '/workspace/main.cpp': 'int main() { return 0; }',
        '/workspace/include/value.hpp': '#define VALUE 1',
        '/sysroot/course.hpp': '#pragma once',
      },
      mode: 'run',
      entrypoint: '/workspace/main.cpp',
    })).resolves.toEqual({ success: true, errors: [] })
    expect(engineCreate).not.toHaveBeenCalled()

    const running = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))

    expect(engineCreate).toHaveBeenCalledExactlyOnceWith('c')
    expect(engine.debugger.enabled).toBe(false)
    expect(engine.fs).toEqual({
      'main.cpp': 'int main() { return 0; }',
      include: {
        'value.hpp': '#define VALUE 1',
      },
      'course.hpp': '#pragma once',
    })
    expect(Object.getPrototypeOf(engine.fs)).toBeNull()
    expect(Object.getPrototypeOf(engine.fs.include)).toBeNull()

    engine.complete()
    await running
  })

  it('prints grouped source and measured cache updates directly to the terminal', async () => {
    const engine = new FakeEngine()
    const statistics = {
      operationId: 1,
      latest: { operation: 'run', cache: { hits: 1, misses: 0, hit_sources: ['stale.cpp'] }, compilerModule: { hits: 0 } },
    }
    Object.assign(engine, { cacheStats: statistics })
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(cppRuntimeProvider)
    const output: string[] = []
    session.events.stdout.subscribe(text => output.push(text))
    await session.prepare({ files: { '/workspace/main.cpp': 'int main() {}', '/workspace/helpers.cpp': 'void helper() {}', '/workspace/value.hpp': '#pragma once' }, mode: 'run' })
    expect(output.join('')).toContain('Initializing execution environment...')
    const running = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    expect(output.join('')).toContain('[build] Building main.cpp, helpers.cpp…')
    expect(output.join('')).not.toMatch(/value.hpp|Cache hits|stale.cpp/)
    statistics.operationId++
    statistics.latest = { operation: 'run', cache: { hits: 1, misses: 1, hit_sources: ['helpers.cpp'] }, compilerModule: { hits: 1 } }
    engine.complete()
    await running
    expect(output.join('')).toContain('[build] Finished building main.cpp')
    expect(output.join('')).toContain('[build] Finished building helpers.cpp')
    expect(output.at(-1)).toContain('[build] Cache hits: helpers.cpp (1) · Cache misses: 1 · compiler loaded from cache')
  })

  it('does not print cache results from a previous engine operation', async () => {
    const engine = new FakeEngine()
    Object.assign(engine, { cacheStats: { operationId: 1, latest: { operation: 'run', cache: { hits: 1, hit_sources: ['stale.cpp'] } } } })
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(cppRuntimeProvider)
    const stdout = vi.fn()
    session.events.stdout.subscribe(stdout)
    await session.prepare({ files: { '/workspace/main.cpp': 'int main() {}' }, mode: 'run' })
    const running = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    engine.complete()
    await running
    expect(stdout.mock.calls.flat().join('')).not.toContain('Cache hits')
  })

  it('validates complete legacy plans and entrypoints at the shared path bound before state changes', async () => {
    const engine = new FakeEngine()
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(cppRuntimeProvider)
    const clears = vi.fn()
    const stdout = vi.fn()
    session.events.terminalClear.subscribe(clears)
    session.events.stdout.subscribe(stdout)
    const legacyPathAtLimit = workspacePathAtLimit.slice('/workspace/'.length)

    await expect(session.prepare({
      files: { [legacyPathAtLimit]: 'accepted at the boundary' },
      mode: 'run',
      entrypoint: legacyPathAtLimit,
    })).resolves.toEqual({ success: true, errors: [] })
    expect(clears).toHaveBeenCalledTimes(1)
    expect(stdout).toHaveBeenCalledTimes(1)

    await expect(session.prepare({
      files: {
        '/workspace/replacement.cpp': 'must not replace the prepared snapshot',
        [workspacePathOverLimit]: 'reject the complete transaction',
      },
      mode: 'run',
      entrypoint: '/workspace/replacement.cpp',
    })).resolves.toMatchObject({
      success: false,
      errors: [expect.stringMatching(/oversized/)],
    })
    await expect(session.prepare({
      files: { [workspacePathAtLimit]: 'must not replace the prepared snapshot' },
      mode: 'run',
      entrypoint: workspacePathOverLimit,
    })).resolves.toMatchObject({
      success: false,
      errors: [expect.stringMatching(/oversized/)],
    })
    expect(clears).toHaveBeenCalledTimes(1)
    expect(stdout).toHaveBeenCalledTimes(1)
    expect(engineCreate).not.toHaveBeenCalled()

    const running = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    expect(engine.fs).toEqual({ [legacyPathAtLimit]: 'accepted at the boundary' })
    engine.complete()
    await running
  })

  it('runs a selected Python entrypoint with normalized stdio', async () => {
    const engine = new FakeEngine()
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(pythonRuntimeProvider)
    const stdout: string[] = []
    const stderr: string[] = []
    session.events.stdout.subscribe((text) => stdout.push(text))
    session.events.stderr.subscribe((text) => stderr.push(text))

    await expect(session.prepare({
      files: {
        '/workspace/lesson.py': 'print("hello")',
        '/workspace/helpers.py': 'VALUE = 1',
      },
      mode: 'run',
      entrypoint: '/workspace/lesson.py',
    })).resolves.toEqual({ success: true, errors: [] })

    const running = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))

    expect(engineCreate).toHaveBeenCalledExactlyOnceWith('python')
    // Web IDE filters against the full prepared workspace itself. The engine's
    // Python-only filter treats only /main.py as user code and would hide
    // imported workspace modules from the call stack.
    expect(engine.debugger.filterInternals).toBe(false)
    expect(engine.debugger.enabled).toBe(false)
    expect(engine.fs).toMatchObject({
      'main.py': expect.stringContaining(
        '__web_ide_runpy.run_path(__web_ide_entrypoint, run_name="__main__")',
      ),
      'lesson.py': 'print("hello")',
      'helpers.py': 'VALUE = 1',
    })

    engine.stdout.emit('hello\n')
    engine.stderr.emit('warning\n')
    session.writeStdin?.('answer')
    session.writeStdin?.('\r')

    expect(stdout).toContain('hello\r\n')
    expect(stderr).toContain('warning\r\n')
    expect(engine.stdin.write).toHaveBeenCalledWith('answer\n')

    engine.complete()
    await running
  })

  it('accepts Python debugging and enables the Python debugger lazily', async () => {
    const engine = new FakeEngine()
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(pythonRuntimeProvider)

    await expect(session.prepare({
      files: { '/workspace/main.py': 'print("debug")' },
      mode: 'debug',
      entrypoint: '/workspace/main.py',
    })).resolves.toEqual({ success: true, errors: [] })
    await expect(session.setBreakpoints('/workspace/main.py', [1])).resolves.toBeUndefined()
    expect(engineCreate).not.toHaveBeenCalled()

    const running = session.start({ mode: 'debug' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))

    expect(engineCreate).toHaveBeenCalledExactlyOnceWith('python')
    expect(engine.debugger.enabled).toBe(true)

    engine.complete()
    await running
  })

  it('builds nested runtime directories without flattening Python imports', async () => {
    const engine = new FakeEngine()
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(pythonRuntimeProvider)

    await expect(session.prepare({
      files: {
        '/workspace/main.py': 'from helpers.steps import move_twice',
        '/workspace/helpers/__init__.py': '',
        '/workspace/helpers/steps.py': 'def move_twice(): pass',
      },
      mode: 'run',
      entrypoint: '/workspace/main.py',
    })).resolves.toEqual({ success: true, errors: [] })

    const running = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    expect(engine.fs).toEqual({
      'main.py': 'from helpers.steps import move_twice',
      helpers: {
        '__init__.py': '',
        'steps.py': 'def move_twice(): pass',
      },
    })
    expect(Object.getPrototypeOf(engine.fs)).toBeNull()
    expect(Object.getPrototypeOf(engine.fs.helpers)).toBeNull()

    engine.complete()
    await running
  })

  it('preserves nested and workspace-root imports in an alternate Python launcher', async () => {
    const engine = new FakeEngine()
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(pythonRuntimeProvider)

    await expect(session.prepare({
      files: {
        '/workspace/apps/demo/start.py': [
          'from sibling import SIBLING',
          'from root_helper import ROOT',
          'print(SIBLING, ROOT)',
        ].join('\n'),
        '/workspace/apps/demo/sibling.py': 'SIBLING = "nested"',
        '/workspace/root_helper.py': 'ROOT = "root"',
      },
      mode: 'run',
      entrypoint: '/workspace/apps/demo/start.py',
    })).resolves.toEqual({ success: true, errors: [] })

    const running = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))

    expect(engine.fs).toMatchObject({
      apps: {
        demo: {
          'start.py': expect.stringContaining('from sibling import SIBLING'),
          'sibling.py': 'SIBLING = "nested"',
        },
      },
      'root_helper.py': 'ROOT = "root"',
    })
    expect(engine.fs['main.py']).toBe([
      'import os as __web_ide_os',
      'import runpy as __web_ide_runpy',
      'import sys as __web_ide_sys',
      '__web_ide_entrypoint = "/apps/demo/start.py"',
      '__web_ide_entrypoint_dir = __web_ide_os.path.dirname(__web_ide_entrypoint) or "/"',
      'if __web_ide_entrypoint_dir in __web_ide_sys.path:',
      '    __web_ide_sys.path.remove(__web_ide_entrypoint_dir)',
      '__web_ide_sys.path.insert(0, __web_ide_entrypoint_dir)',
      'if "/" not in __web_ide_sys.path:',
      '    __web_ide_sys.path.insert(1, "/")',
      '__web_ide_runpy.run_path(__web_ide_entrypoint, run_name="__main__")',
    ].join('\n'))
    expect(Object.getPrototypeOf(engine.fs.apps)).toBeNull()
    expect(Object.getPrototypeOf((engine.fs.apps as Record<string, unknown>).demo)).toBeNull()

    engine.complete()
    await running
  })

  it('rejects traversal and file-directory collisions before loading the engine', async () => {
    const session = createSession(pythonRuntimeProvider)

    await expect(session.prepare({
      files: { '/workspace/../escape.py': 'print("escaped")' },
      mode: 'run',
    })).resolves.toMatchObject({
      success: false,
      errors: [expect.stringContaining('not canonical')],
    })
    await expect(session.prepare({
      files: {
        '/workspace/helpers': 'not a directory',
        '/workspace/helpers/steps.py': 'def move(): pass',
      },
      mode: 'run',
    })).resolves.toMatchObject({
      success: false,
      errors: [expect.stringContaining('both a file and directory')],
    })
    expect(engineCreate).not.toHaveBeenCalled()
  })

  it('rejects cross-plane files that flatten to the same engine path', async () => {
    const session = createSession(pythonRuntimeProvider)

    await expect(session.prepare({
      files: {
        '/workspace/lib/support.py': 'student content',
        '/sysroot/lib/support.py': 'execution-only content',
      },
      mode: 'run',
    })).resolves.toEqual({
      success: false,
      errors: [
        'Runtime file paths "/sysroot/lib/support.py" and "/workspace/lib/support.py" both flatten to "lib/support.py"',
      ],
    })
    expect(engineCreate).not.toHaveBeenCalled()
  })

  it('treats special object-property names as ordinary runtime files', async () => {
    const engine = new FakeEngine()
    engineCreate.mockResolvedValueOnce(engine)
    const session = createSession(pythonRuntimeProvider)
    const files = JSON.parse('{"/workspace/__proto__/module.py":"VALUE = 1","/workspace/main.py":"pass"}') as Record<string, string>

    await expect(session.prepare({
      files,
      mode: 'run',
      entrypoint: '/workspace/main.py',
    })).resolves.toEqual({ success: true, errors: [] })

    const running = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    expect(Object.hasOwn(engine.fs, '__proto__')).toBe(true)
    expect(engine.fs.__proto__).toEqual({ 'module.py': 'VALUE = 1' })
    expect(Object.getPrototypeOf(engine.fs)).toBeNull()
    expect(Object.getPrototypeOf(engine.fs.__proto__)).toBeNull()

    engine.complete()
    await running
  })
})
