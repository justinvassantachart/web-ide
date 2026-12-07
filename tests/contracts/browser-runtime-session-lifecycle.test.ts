import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const engineCreate = vi.hoisted(() =>
  vi.fn<(language: string) => Promise<unknown>>(),
)

vi.mock('debugger-sh', () => ({
  Engine: { create: engineCreate },
}))

import { cppRuntimeProvider, pythonRuntimeProvider } from '../../src/runtimes/providers'
import { BrowserRuntimeSession } from '../../src/runtimes/BrowserRuntimeSession'
import { registerRuntimeHostService } from '../../src/runtimes/host-service'
import type {
  RuntimeExecutionMode,
  RuntimeHostServiceV1,
  RuntimeHostDevice,
  RuntimeHostDeviceOpener,
  RuntimeSession,
  RuntimeExecutionPlan,
} from '../../src/web-ide/contracts/runtime'

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly settled: boolean
  resolve(value: T): void
  reject(error: unknown): void
}

interface FakeRunError {
  type: 'error'
  error: { type: string; message: string }
}

type FakeRunResult =
  | { type: 'completed'; exitCode: number; timing?: { totalMs: number; buildMs: number; runMs: number } }
  | { type: 'stopped' }
  | FakeRunError

interface DapRequest {
  command: string
  arguments?: Record<string, unknown>
}

interface DapResponse {
  success?: boolean
  body?: Record<string, unknown>
}

function deferred<T>(): Deferred<T> {
  let settled = false
  let settle!: (value: T) => void
  let rejectPromise!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve
    rejectPromise = reject
  })
  return {
    promise,
    get settled() {
      return settled
    },
    resolve(value) {
      if (settled) return
      settled = true
      settle(value)
    },
    reject(error) {
      if (settled) return
      settled = true
      rejectPromise(error)
    },
  }
}

class FakeDataStream {
  private readonly listeners = new Set<(chunk: Uint8Array) => void>()

  readonly on = vi.fn(
    (_event: 'data', listener: (chunk: Uint8Array) => void): void => {
      this.listeners.add(listener)
    },
  )

  emit(text: string): void {
    this.emitBytes(new TextEncoder().encode(text))
  }

  emitBytes(chunk: Uint8Array): void {
    for (const listener of this.listeners) listener(chunk)
  }
}

class FakeDebugger {
  enabled = false
  readonly requests: DapRequest[] = []
  responder: (request: DapRequest) => DapResponse = () => ({ success: true })
  private readonly listeners = new Set<(message: unknown) => void>()

  readonly on = vi.fn(
    (_event: 'event', listener: (message: unknown) => void): void => {
      this.listeners.add(listener)
    },
  )

  readonly send = vi.fn((message: unknown): DapResponse => {
    const request = message as DapRequest
    this.requests.push(request)
    return this.responder(request)
  })

  emit(event: string, body?: Record<string, unknown>): void {
    const message = { type: 'event', event, body }
    for (const listener of this.listeners) listener(message)
  }
}

class FakeEngine {
  fs: Record<string, unknown> = {}
  declare binaryFiles: Record<string, Uint8Array>
  declare cppArtifacts?: { precompiledHeader?: string; cacheCertificate?: string }
  readonly stdout = new FakeDataStream()
  readonly stderr = new FakeDataStream()
  readonly stdin = { write: vi.fn(() => Promise.resolve()) }
  readonly debugger = new FakeDebugger()
  readonly calls: string[] = []
  settleRunOnStop = true
  private readonly runs: Deferred<FakeRunResult>[] = []
  readonly hostServices = new Map<string, RuntimeHostServiceV1>()
  readonly hostServiceDisposals = vi.fn<(capability: string) => void>()

  readonly run = vi.fn((): Promise<FakeRunResult> => {
    this.calls.push('run')
    const invocation = deferred<FakeRunResult>()
    this.runs.push(invocation)
    return invocation.promise
  })

  readonly dispose = vi.fn(async () => { this.stop() })
  readonly stop = vi.fn((): void => {
    if (this.settleRunOnStop) this.activeRun()?.resolve({ type: 'stopped' })
  })

  readonly registerHostService = vi.fn((service: RuntimeHostServiceV1) => {
    if (this.activeRun()) throw new Error('host services cannot change during a run')
    if (this.hostServices.has(service.capability)) throw new Error('duplicate host service')
    this.hostServices.set(service.capability, service)
    let active = true
    return {
      dispose: () => {
        if (!active) return
        if (this.activeRun()) throw new Error('host services cannot change during a run')
        active = false
        this.hostServices.delete(service.capability)
        this.hostServiceDisposals(service.capability)
      },
    }
  })

  complete(result: FakeRunResult): void {
    const active = this.activeRun()
    if (!active) throw new Error('No active fake run')
    active.resolve(result)
  }

  fail(error: unknown): void {
    const active = this.activeRun()
    if (!active) throw new Error('No active fake run')
    active.reject(error)
  }

  private activeRun(): Deferred<FakeRunResult> | undefined {
    return [...this.runs].reverse().find((run) => !run.settled)
  }
}

const sessions: RuntimeSession[] = []
const workspace = { '/workspace/main.cpp': 'int main() { return 0; }' }

function createSession(): RuntimeSession {
  const session = cppRuntimeProvider.createSession()
  sessions.push(session)
  return session
}

function byteDeviceEngine(invokeReturnedCleanup = false) {
  const engine = Object.assign(new FakeEngine(), { hostDevice: undefined as RuntimeHostDeviceOpener | undefined })
  const originalRun = engine.run.getMockImplementation()!
  const devices: RuntimeHostDevice[] = []
  const aborts: AbortController[] = []
  engine.run.mockImplementation(() => {
    const opener = engine.hostDevice
    const abort = new AbortController()
    aborts.push(abort)
    const device: RuntimeHostDevice = {
      signal: abort.signal,
      onData: vi.fn(() => vi.fn()),
      write: vi.fn(async () => {}),
    }
    devices.push(device)
    const cleanup = opener?.(device)
    // The real engine closes its signal and ignores the opener's return value.
    // Also exercise compatibility with engines which invoke that return value.
    return originalRun().finally(() => { abort.abort(); if (invokeReturnedCleanup) cleanup?.() })
  })
  return { engine, devices, aborts }
}

describe.each([
  { language: 'C/C++', provider: cppRuntimeProvider, file: '/workspace/main.cpp', source: 'int main() { return 0; }' },
  { language: 'Python', provider: pythonRuntimeProvider, file: '/workspace/main.py', source: 'print("hello")' },
])('optional public byte device registration: $language', ({ provider, file, source }) => {
  const workspace = { [file]: source }
  function createSession(): RuntimeSession {
    const session = provider.createSession()
    sessions.push(session)
    return session
  }
  async function beginRun(session: RuntimeSession, engine: FakeEngine, mode: RuntimeExecutionMode) {
    await session.prepare({ files: workspace, mode })
    const running = session.start({ mode })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalled())
    return { running }
  }
  it('is lazy, unique and rejects invalid or disposed registrations', async () => {
    const session = createSession()
    const registration = session.registerHostDevice!(() => {})
    expect(engineCreate).not.toHaveBeenCalled()
    expect(() => session.registerHostDevice!(() => {})).toThrow('already registered')
    registration.dispose()
    expect(() => session.registerHostDevice!(null as unknown as RuntimeHostDeviceOpener)).toThrow('must be a function')
    expect(provider.capabilities.hostChannels).not.toBe(true)
    await session.disposeAndWait!()
    expect(() => session.registerHostDevice!(() => {})).toThrow('disposed')
  })

  it('passes each engine-owned device only to its owning instance and keeps old runs unchanged when omitted', async () => {
    const first = createSession(), second = createSession(), plain = createSession()
    const a = byteDeviceEngine(), b = byteDeviceEngine(), legacy = new FakeEngine()
    engineCreate.mockResolvedValueOnce(a.engine).mockResolvedValueOnce(b.engine).mockResolvedValueOnce(legacy)
    const openA = vi.fn<RuntimeHostDeviceOpener>(), openB = vi.fn<RuntimeHostDeviceOpener>()
    first.registerHostDevice!(openA)
    second.registerHostDevice!(openB)
    const runA = await beginRun(first, a.engine, 'run')
    const runB = await beginRun(second, b.engine, 'run')
    const runPlain = await beginRun(plain, legacy, 'run')
    expect(openA).toHaveBeenCalledExactlyOnceWith(a.devices[0])
    expect(openB).toHaveBeenCalledExactlyOnceWith(b.devices[0])
    expect('hostDevice' in legacy).toBe(false)
    await first.stopAndWait!()
    expect(a.devices[0].signal.aborted).toBe(true)
    expect(b.devices[0].signal.aborted).toBe(false)
    b.engine.complete({ type: 'completed', exitCode: 0 })
    legacy.complete({ type: 'completed', exitCode: 0 })
    await Promise.all([runA.running, runB.running, runPlain.running])
  })

  it('fails explicitly with an older engine, then permits an omitted-device retry', async () => {
    const session = createSession(), engine = new FakeEngine()
    engineCreate.mockResolvedValue(engine)
    const registration = session.registerHostDevice!(() => {})
    await session.prepare({ files: workspace, mode: 'run' })
    await session.start({ mode: 'run' })
    expect(await session.waitForSettlement!()).toMatchObject({ type: 'error', error: { message: 'The loaded runtime engine does not support configured host devices' } })
    expect(engine.run).not.toHaveBeenCalled()
    expect('hostDevice' in engine).toBe(false)
    registration.dispose()
    const { running } = await beginRun(session, engine, 'run')
    engine.complete({ type: 'completed', exitCode: 0 })
    await running
  })

  it('retains active cleanup and makes stale disposal harmless to the next registration', async () => {
    const session = createSession(), { engine, devices } = byteDeviceEngine()
    engineCreate.mockResolvedValue(engine)
    const cleanup = vi.fn(), firstOpen = vi.fn(() => cleanup), secondOpen = vi.fn<RuntimeHostDeviceOpener>()
    const first = session.registerHostDevice!(firstOpen)
    const { running } = await beginRun(session, engine, 'run')
    first.dispose()
    expect(engine.hostDevice).toBeUndefined()
    expect(devices[0].signal.aborted).toBe(false)
    expect(cleanup).not.toHaveBeenCalled()
    expect(() => session.registerHostDevice!(secondOpen)).toThrow('pending or active run')
    await session.stopAndWait!()
    await running
    expect(cleanup).toHaveBeenCalledTimes(1)
    session.registerHostDevice!(secondOpen)
    const nextOpener = engine.hostDevice
    first.dispose()
    expect(engine.hostDevice).toBe(nextOpener)
    const next = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(2))
    expect(firstOpen).toHaveBeenCalledTimes(1)
    expect(secondOpen).toHaveBeenCalledExactlyOnceWith(devices[1])
    engine.complete({ type: 'completed', exitCode: 0 })
    await next
  })

  it('closes only once when an engine also invokes the returned cleanup', async () => {
    const session = createSession(), { engine } = byteDeviceEngine(true)
    engineCreate.mockResolvedValue(engine)
    const cleanup = vi.fn()
    session.registerHostDevice!(() => cleanup)
    const { running } = await beginRun(session, engine, 'run')
    engine.complete({ type: 'completed', exitCode: 0 })
    await running
    expect(cleanup).toHaveBeenCalledTimes(1)
    await session.disposeAndWait!()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('closes after the opener returns when the device aborts during opening', async () => {
    const session = createSession(), { engine, aborts } = byteDeviceEngine(true)
    engineCreate.mockResolvedValue(engine)
    const cleanup = vi.fn()
    session.registerHostDevice!(() => {
      aborts[0].abort()
      expect(cleanup).not.toHaveBeenCalled()
      return cleanup
    })
    const { running } = await beginRun(session, engine, 'run')
    expect(cleanup).toHaveBeenCalledTimes(1)
    engine.complete({ type: 'completed', exitCode: 0 })
    await running
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('removes bridge listeners when an opener fails and preserves that error', async () => {
    const session = createSession(), { engine } = byteDeviceEngine()
    engineCreate.mockResolvedValue(engine)
    const failure = new Error('synthetic opener failure')
    const removals: ReturnType<typeof vi.spyOn>[] = []
    session.registerHostDevice!(device => {
      removals.push(vi.spyOn(device.signal, 'removeEventListener'))
      throw failure
    })
    const { running } = await beginRun(session, engine, 'run')
    await running
    expect(await session.waitForSettlement!()).toMatchObject({
      type: 'error', error: { message: failure.message },
    })
    expect(removals).toHaveLength(1)
    expect(removals[0]).toHaveBeenCalledExactlyOnceWith('abort', expect.any(Function))
  })

  it('contains cleanup exceptions so closure still settles the run', async () => {
    const session = createSession(), { engine, devices } = byteDeviceEngine(true)
    engineCreate.mockResolvedValue(engine)
    const failure = new Error('synthetic cleanup failure')
    const cleanup = vi.fn(() => { throw failure })
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    session.registerHostDevice!(() => cleanup)
    const { running } = await beginRun(session, engine, 'run')
    engine.complete({ type: 'completed', exitCode: 0 })
    await running
    expect(await session.waitForSettlement!()).toMatchObject({ type: 'completed', exitCode: 0 })
    expect(devices[0].signal.aborted).toBe(true)
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledExactlyOnceWith('[BrowserRuntimeSession] host-device cleanup failed', failure)
    report.mockRestore()
  })

  it('waits for old run cleanup before reopening during a rapid restart', async () => {
    const session = createSession(), { engine, devices } = byteDeviceEngine()
    engine.settleRunOnStop = false
    engineCreate.mockResolvedValue(engine)
    const order: string[] = []
    session.registerHostDevice!(() => { order.push('open'); return () => { order.push('close') } })
    const first = await beginRun(session, engine, 'run')
    session.stop()
    const second = session.start({ mode: 'run' })
    await Promise.resolve()
    expect(engine.run).toHaveBeenCalledTimes(1)
    engine.complete({ type: 'stopped' })
    await first.running
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(2))
    expect(order).toEqual(['open', 'close', 'open'])
    expect(devices[0].signal.aborted).toBe(true)
    expect(devices[1].signal.aborted).toBe(false)
    engine.complete({ type: 'completed', exitCode: 0 })
    await second
    expect(order).toEqual(['open', 'close', 'open', 'close'])
  })

  it('rejects new registration during initialization and never adopts a disposed opener', async () => {
    const session = createSession(), pending = deferred<unknown>(), { engine } = byteDeviceEngine()
    engineCreate.mockReturnValueOnce(pending.promise)
    const open = vi.fn<RuntimeHostDeviceOpener>(), registration = session.registerHostDevice!(open)
    await session.prepare({ files: workspace, mode: 'run' })
    const start = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engineCreate).toHaveBeenCalledTimes(1))
    registration.dispose()
    expect(() => session.registerHostDevice!(open)).toThrow('pending or active run')
    const disposal = session.disposeAndWait!()
    pending.resolve(engine)
    await Promise.all([start, disposal])
    expect(engine.run).not.toHaveBeenCalled()
    expect(engine.hostDevice).toBeUndefined()
    expect(open).not.toHaveBeenCalled()
    expect(engine.stop).toHaveBeenCalledTimes(1)
  })

  it('reattaches the same registration only to the replacement engine after a DAP crash', async () => {
    const session = createSession(), first = byteDeviceEngine(), second = byteDeviceEngine()
    first.engine.debugger.responder = () => { throw new Error('synthetic DAP crash') }
    engineCreate.mockResolvedValueOnce(first.engine).mockResolvedValueOnce(second.engine)
    const cleanup = vi.fn(), open = vi.fn(() => cleanup)
    session.registerHostDevice!(open)
    const crashing = await beginRun(session, first.engine, 'debug')
    await crashing.running
    expect(await session.waitForSettlement!()).toMatchObject({ type: 'error' })
    expect(first.engine.hostDevice).toBeUndefined()
    expect(cleanup).toHaveBeenCalledTimes(1)
    const next = await beginRun(session, second.engine, 'run')
    expect(open).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenLastCalledWith(second.devices[0])
    second.engine.complete({ type: 'completed', exitCode: 0 })
    await next.running
    expect(cleanup).toHaveBeenCalledTimes(2)
  })
})

function createHostSession(): RuntimeSession {
  const session = new BrowserRuntimeSession({
    id: 'synthetic.runtime.host',
    languageIds: ['cpp'],
    engineLanguage: 'c',
    capabilities: {
      debug: true,
      breakpoints: true,
      stdin: true,
      graphics: false,
      hostChannels: true,
    },
  })
  sessions.push(session)
  return session
}

const hostService: RuntimeHostServiceV1 = {
  capability: 'synthetic.host',
  version: 1,
  limits: {
    maxFrameBytes: 16 * 1024,
    maxPendingSends: 8,
    maxInFlightRequests: 8,
  },
  open: () => ({ dispose() {} }),
}

async function beginRun(
  session: RuntimeSession,
  engine: FakeEngine,
  mode: RuntimeExecutionMode,
): Promise<{ running: Promise<void> }> {
  await session.prepare({ files: workspace, mode })
  const running = session.start({ mode })
  await vi.waitFor(() => expect(engine.run).toHaveBeenCalled())
  return { running }
}

function commands(engine: FakeEngine, command: string): DapRequest[] {
  return engine.debugger.requests.filter((request) => request.command === command)
}

beforeEach(() => {
  engineCreate.mockReset()
})

afterEach(() => {
  for (const session of sessions.splice(0).reverse()) session.dispose?.()
  vi.useRealTimers()
})

describe('BrowserRuntimeSession run lifecycle', () => {
  it('retries a rejected optional PCH once before user execution in Debug', async () => {
    const mode = 'debug' as const
    const engine = Object.assign(new FakeEngine(), { binaryFiles: {} })
    engineCreate.mockResolvedValueOnce(engine)
    const adapter = createSession()
    const exit = vi.fn()
    adapter.events.exit.subscribe(exit)
    await adapter.prepare({ files: workspace, mode,
      binaryFiles: { '/sysroot/headers.pch': new Uint8Array([1]) },
      cppArtifacts: { precompiledHeader: '/sysroot/headers.pch', fallbackToSource: true, cacheCertificate: '{ "schema": 1 }\n' },
    })
    const running = adapter.start({ mode })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    engine.stderr.emit('error: PCH file uses an older PCH format that is no longer supported\n')
    engine.complete({ type: 'completed', exitCode: 1, timing: { totalMs: 10, buildMs: 10, runMs: 0 } })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(2))
    expect(exit).not.toHaveBeenCalled()
    expect(engine.cppArtifacts?.precompiledHeader).toBeUndefined()
    expect(engine.cppArtifacts?.cacheCertificate).toBe('{ "schema": 1 }\n')
    if (mode === 'debug') expect(commands(engine, 'initialize')).toHaveLength(2)
    engine.complete({ type: 'completed', exitCode: 0 })
    await running
    expect(exit).toHaveBeenCalledExactlyOnceWith(0)
  })

  it('never retries ordinary Run even when its PCH-like error has rounded execution timing', async () => {
    const engine = Object.assign(new FakeEngine(), { binaryFiles: {} })
    engineCreate.mockResolvedValueOnce(engine)
    const adapter = createSession()
    await adapter.prepare({ files: workspace, mode: 'run',
      binaryFiles: { '/sysroot/headers.pch': new Uint8Array([1]) },
      cppArtifacts: { precompiledHeader: '/sysroot/headers.pch', fallbackToSource: true },
    })
    const running = adapter.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    engine.stderr.emit('error: PCH file uses an older PCH format that is no longer supported\n')
    engine.complete({ type: 'completed', exitCode: 1, timing: { totalMs: 10, buildMs: 10, runMs: 0 } })
    await running
    expect(engine.run).toHaveBeenCalledTimes(1)
  })

  it('honors a synchronous Stop from the PCH recovery message', async () => {
    const engine = Object.assign(new FakeEngine(), { binaryFiles: {} })
    engineCreate.mockResolvedValueOnce(engine)
    const adapter = createSession()
    adapter.events.stderr.subscribe(text => {
      if (text.includes('recompiling from source')) adapter.stop()
    })
    await adapter.prepare({ files: workspace, mode: 'debug',
      binaryFiles: { '/sysroot/headers.pch': new Uint8Array([1]) },
      cppArtifacts: { precompiledHeader: '/sysroot/headers.pch', fallbackToSource: true },
    })
    const running = adapter.start({ mode: 'debug' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    engine.stderr.emit('error: PCH file uses an older PCH format that is no longer supported\n')
    engine.complete({ type: 'completed', exitCode: 1, timing: { totalMs: 10, buildMs: 10, runMs: 0 } })
    await running
    expect(engine.run).toHaveBeenCalledTimes(1)
    await expect(adapter.waitForSettlement!()).resolves.toEqual({ type: 'stopped' })
  })

  it('cancels the rejected PCH debug attempt timeout before configuring its replacement', async () => {
    vi.useFakeTimers()
    const engine = Object.assign(new FakeEngine(), { binaryFiles: {} })
    engineCreate.mockResolvedValueOnce(engine)
    const adapter = createSession()
    await adapter.prepare({ files: workspace, mode: 'debug',
      binaryFiles: { '/sysroot/headers.pch': new Uint8Array([1]) },
      cppArtifacts: { precompiledHeader: '/sysroot/headers.pch', fallbackToSource: true },
    })
    const running = adapter.start({ mode: 'debug' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    engine.stderr.emit('error: PCH file uses an older PCH format that is no longer supported\n')
    engine.complete({ type: 'completed', exitCode: 1, timing: { totalMs: 10, buildMs: 10, runMs: 0 } })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(2))
    engine.debugger.emit('initialized')
    await vi.advanceTimersByTimeAsync(1)
    expect(commands(engine, 'configurationDone')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(121_000)
    expect(engine.stop).not.toHaveBeenCalled()
    engine.complete({ type: 'completed', exitCode: 0 })
    await running
  })


  it('snapshots binary inputs, maps artifact paths and clears them on the next prepare', async () => {
    const session = createSession()
    const engine = Object.assign(new FakeEngine(), {
      binaryFiles: {} as Record<string, Uint8Array>,
      cppArtifacts: undefined as RuntimeExecutionPlan['cppArtifacts'],
    })
    engineCreate.mockResolvedValue(engine)
    const bytes = new Uint8Array([1, 2, 3])
    const sources = ['/workspace/main.cpp']
    expect(await session.prepare({ files: workspace, mode: 'run',
      binaryFiles: { '/sysroot/support.a': bytes },
      cppArtifacts: { sources, archives: ['/sysroot/support.a'] },
    })).toEqual({ success: true, errors: [] })
    bytes.fill(0); sources[0] = '/workspace/changed.cpp'
    const running = session.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledOnce())
    expect(engine.binaryFiles).toEqual({ '/support.a': new Uint8Array([1, 2, 3]) })
    expect(engine.cppArtifacts).toMatchObject({ sources: ['/main.cpp'], archives: ['/support.a'] })
    engine.complete({ type: 'completed', exitCode: 0 }); await running
    const next = await beginRun(session, engine, 'run')
    expect(engine.binaryFiles).toEqual({}); expect(engine.cppArtifacts).toBeUndefined()
    engine.complete({ type: 'completed', exitCode: 0 }); await next.running
  })

  it('rejects binary path collisions and unsupported engines without starting them', async () => {
    const session = createSession(), engine = new FakeEngine()
    engineCreate.mockResolvedValue(engine)
    for (const path of ['/sysroot/main.cpp', '/sysroot/main.cpp/child', '/sysroot/../support.a']) {
      expect((await session.prepare({ files: workspace, mode: 'run',
        binaryFiles: { [path]: new Uint8Array([1]) },
      })).success).toBe(false)
    }
    await session.prepare({ files: workspace, mode: 'run', binaryFiles: { '/sysroot/support.a': new Uint8Array([1]) } })
    await session.start({ mode: 'run' })
    expect(await session.waitForSettlement!()).toMatchObject({ type: 'error', error: {
      message: 'This debugger-sh build does not support precompiled C++ inputs',
    } })
    expect(engine.run).not.toHaveBeenCalled()
  })

  it('keeps default providers unsupported without loading or mutating an engine', () => {
    const adapter = createSession()
    expect(() => registerRuntimeHostService(adapter, hostService)).toThrow(/does not support host services/)
    expect(engineCreate).not.toHaveBeenCalled()
  })

  it('registers configured services on the adopted engine and defers close until run teardown', async () => {
    const engine = new FakeEngine()
    const adapter = createHostSession()
    engineCreate.mockResolvedValueOnce(engine)
    const registration = registerRuntimeHostService(adapter, hostService)

    const { running } = await beginRun(adapter, engine, 'run')
    expect(engine.hostServices.get(hostService.capability)).toMatchObject({
      capability: hostService.capability,
      version: 1,
      limits: hostService.limits,
    })
    registration.dispose()
    registration.dispose()
    expect(engine.hostServices.has(hostService.capability)).toBe(true)

    engine.complete({ type: 'completed', exitCode: 0 })
    await running
    await vi.waitFor(() => expect(engine.hostServices.size).toBe(0))
    expect(engine.hostServiceDisposals).toHaveBeenCalledExactlyOnceWith(hostService.capability)
  })

  it('unregisters after a rejected run without leaking a derived rejection', async () => {
    const engine = new FakeEngine()
    const adapter = createHostSession()
    engineCreate.mockResolvedValueOnce(engine)
    const registration = registerRuntimeHostService(adapter, hostService)

    const { running } = await beginRun(adapter, engine, 'run')
    registration.dispose()
    engine.fail(new Error('synthetic runtime rejection'))

    await expect(running).resolves.toBeUndefined()
    await vi.waitFor(() => expect(engine.hostServices.size).toBe(0))
    expect(engine.hostServiceDisposals).toHaveBeenCalledExactlyOnceWith(hostService.capability)
  })

  it('keeps identical configured services isolated across two runtime instances', async () => {
    const firstEngine = new FakeEngine()
    const secondEngine = new FakeEngine()
    const first = createHostSession()
    const second = createHostSession()
    engineCreate.mockResolvedValueOnce(firstEngine).mockResolvedValueOnce(secondEngine)
    const firstRegistration = registerRuntimeHostService(first, hostService)
    const secondRegistration = registerRuntimeHostService(second, hostService)

    const firstRun = await beginRun(first, firstEngine, 'run')
    const secondRun = await beginRun(second, secondEngine, 'run')
    expect(firstEngine.hostServices.size).toBe(1)
    expect(secondEngine.hostServices.size).toBe(1)

    firstRegistration.dispose()
    firstEngine.complete({ type: 'completed', exitCode: 0 })
    await firstRun.running
    await vi.waitFor(() => expect(firstEngine.hostServices.size).toBe(0))
    expect(secondEngine.hostServices.size).toBe(1)

    secondEngine.complete({ type: 'completed', exitCode: 0 })
    await secondRun.running
    secondRegistration.dispose()
    expect(secondEngine.hostServices.size).toBe(0)
  })

  it('unregisters configured services exactly once when the owning session closes', async () => {
    const engine = new FakeEngine()
    const adapter = createHostSession()
    engineCreate.mockResolvedValueOnce(engine)
    registerRuntimeHostService(adapter, hostService)
    const { running } = await beginRun(adapter, engine, 'run')

    const firstDisposal = adapter.disposeAndWait!()
    expect(adapter.disposeAndWait!()).toBe(firstDisposal)
    await running
    await firstDisposal

    expect(engine.hostServices.size).toBe(0)
    expect(engine.hostServiceDisposals).toHaveBeenCalledExactlyOnceWith(hostService.capability)
  })

  it('fails safely when a configured engine version lacks the host-service bridge', async () => {
    const engine = new FakeEngine()
    Object.defineProperty(engine, 'registerHostService', { value: undefined })
    const adapter = createHostSession()
    engineCreate.mockResolvedValueOnce(engine)
    registerRuntimeHostService(adapter, hostService)
    await adapter.prepare({ files: workspace, mode: 'run' })

    const running = adapter.start({ mode: 'run' })
    const settlement = adapter.waitForSettlement!()
    await running

    await expect(settlement).resolves.toEqual({
      type: 'error',
      error: {
        type: 'Error',
        message: 'The loaded runtime engine does not support configured host services',
      },
    })
    expect(engine.run).not.toHaveBeenCalled()
    expect(engine.stop).toHaveBeenCalledTimes(1)
  })

  it('publishes one stable completed settlement without changing the void start API', async () => {
    const engine = new FakeEngine()
    const adapter = createSession()
    engineCreate.mockResolvedValueOnce(engine)

    const { running } = await beginRun(adapter, engine, 'run')
    const firstSettlement = adapter.waitForSettlement!()
    const sameSettlement = adapter.waitForSettlement!()
    expect(sameSettlement).toBe(firstSettlement)

    engine.complete({ type: 'completed', exitCode: 7 })

    await expect(running).resolves.toBeUndefined()
    await expect(firstSettlement).resolves.toEqual({
      type: 'completed',
      exitCode: 7,
    })
    expect(adapter.stopAndWait!()).toBe(firstSettlement)
    // The default provider retains its worker, so an idle stop releases it once.
    expect(engine.stop).toHaveBeenCalledTimes(1)
  })

  it('shares one pending stopped settlement across repeated running stops', async () => {
    const engine = new FakeEngine()
    const adapter = createSession()
    const exits: number[] = []
    engineCreate.mockResolvedValueOnce(engine)
    engine.settleRunOnStop = false
    adapter.events.exit.subscribe((code) => exits.push(code))

    const { running } = await beginRun(adapter, engine, 'run')
    const pendingSettlement = adapter.waitForSettlement!()
    const firstStop = adapter.stopAndWait!()
    const repeatedStop = adapter.stopAndWait!()

    expect(firstStop).toBe(pendingSettlement)
    expect(repeatedStop).toBe(firstStop)
    let stopSettled = false
    void firstStop.then(() => {
      stopSettled = true
    })
    await Promise.resolve()
    expect(stopSettled).toBe(false)
    engine.complete({ type: 'stopped' })
    await expect(firstStop).resolves.toEqual({ type: 'stopped' })
    await running
    expect(engine.stop).toHaveBeenCalledTimes(1)
    expect(exits).toEqual([0])
  })

  it('awaits the same stopped settlement when a debug session is paused', async () => {
    vi.useFakeTimers()
    const engine = new FakeEngine()
    const adapter = createSession()
    const paused = vi.fn()
    engineCreate.mockResolvedValueOnce(engine)
    engine.debugger.responder = ({ command }) => {
      if (command === 'stackTrace') {
        return {
          success: true,
          body: {
            stackFrames: [
              { id: 1, name: 'main', line: 3, source: { path: '/main.cpp' } },
            ],
          },
        }
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } }
      return { success: true }
    }
    adapter.events.debugPaused.subscribe(paused)

    const { running } = await beginRun(adapter, engine, 'debug')
    engine.debugger.emit('stopped', { threadId: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(paused).toHaveBeenCalledTimes(1)

    const pendingSettlement = adapter.waitForSettlement!()
    expect(adapter.stopAndWait!()).toBe(pendingSettlement)
    await expect(pendingSettlement).resolves.toEqual({ type: 'stopped' })
    await running
    expect(engine.stop).toHaveBeenCalledTimes(1)
  })

  it('preserves run-before-initialize ordering and retries configuration until acknowledged', async () => {
    vi.useFakeTimers()
    const engine = new FakeEngine()
    const adapter = createSession()
    const exits: number[] = []
    let configurationAttempts = 0
    engineCreate.mockResolvedValueOnce(engine)
    engine.debugger.responder = ({ command }) => {
      engine.calls.push(command)
      if (command === 'configurationDone') {
        configurationAttempts += 1
        return { success: configurationAttempts >= 2 }
      }
      return { success: true }
    }
    adapter.events.exit.subscribe((code) => exits.push(code))

    const { running } = await beginRun(adapter, engine, 'debug')

    expect(engine.calls.slice(0, 2)).toEqual(['run', 'initialize'])
    engine.debugger.emit('initialized')
    expect(commands(engine, 'configurationDone')).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(0)
    expect(commands(engine, 'configurationDone')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(49)
    expect(commands(engine, 'configurationDone')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(commands(engine, 'configurationDone')).toHaveLength(2)
    expect(engine.debugger.requests.map(({ command }) => command)).toEqual([
      'initialize',
      'setBreakpoints',
      'setExceptionBreakpoints',
      'configurationDone',
      'setBreakpoints',
      'setExceptionBreakpoints',
      'configurationDone',
    ])

    engine.complete({ type: 'completed', exitCode: 7 })
    await running

    expect(exits).toEqual([7])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds debugger configuration retries and terminates a blocked session', async () => {
    vi.useFakeTimers()
    const engine = new FakeEngine()
    const adapter = createSession()
    const exits: number[] = []
    const errors: string[] = []
    engineCreate.mockResolvedValueOnce(engine)
    engine.debugger.responder = ({ command }) => ({
      success: command !== 'configurationDone',
    })
    adapter.events.exit.subscribe((code) => exits.push(code))
    adapter.events.stderr.subscribe((text) => errors.push(text))

    const { running } = await beginRun(adapter, engine, 'debug')
    const settlement = adapter.waitForSettlement!()
    engine.debugger.emit('initialized')
    await vi.advanceTimersByTimeAsync(120_000)
    await running

    expect(commands(engine, 'configurationDone').length).toBeGreaterThan(1)
    expect(commands(engine, 'configurationDone').length).toBeLessThan(3_000)
    expect(engine.stop).toHaveBeenCalledTimes(1)
    expect(exits).toEqual([1])
    expect(errors.join('')).toContain('Debugger configuration timed out')
    await expect(settlement).resolves.toEqual({
      type: 'error',
      error: {
        type: 'DebuggerConfigurationError',
        message: 'Debugger configuration timed out before the runtime became ready.',
      },
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retries a failed stackTrace once and cancels the retry when its session stops', async () => {
    vi.useFakeTimers()
    const engine = new FakeEngine()
    const adapter = createSession()
    const pauses: number[] = []
    let stackAttempts = 0
    let stackReady = true
    engineCreate.mockResolvedValueOnce(engine)
    engine.debugger.responder = ({ command }) => {
      if (command === 'stackTrace') {
        stackAttempts += 1
        if (!stackReady || stackAttempts === 1) return { success: false }
        return {
          success: true,
          body: {
            stackFrames: [
              { id: 1, name: 'main', line: 8, source: { path: '/main.cpp' } },
            ],
          },
        }
      }
      if (command === 'scopes') {
        return { success: true, body: { scopes: [] } }
      }
      return { success: true }
    }
    adapter.events.debugPaused.subscribe(({ line }) => pauses.push(line ?? -1))

    const { running } = await beginRun(adapter, engine, 'debug')
    engine.debugger.emit('initialized')
    await vi.advanceTimersByTimeAsync(0)
    engine.debugger.emit('stopped', { threadId: 1 })

    await vi.advanceTimersByTimeAsync(0)
    expect(stackAttempts).toBe(1)
    expect(pauses).toEqual([])
    await vi.advanceTimersByTimeAsync(50)
    expect(stackAttempts).toBe(2)
    expect(pauses).toEqual([8])

    stackReady = false
    engine.debugger.emit('stopped', { threadId: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(stackAttempts).toBe(3)
    adapter.stop()
    await vi.advanceTimersByTimeAsync(50)
    await running

    expect(stackAttempts).toBe(3)
    expect(pauses).toEqual([8])
  })

  it('does not let deferred events from a stopped run affect its replacement', async () => {
    vi.useFakeTimers()
    const engine = new FakeEngine()
    const adapter = createSession()
    engineCreate.mockResolvedValueOnce(engine)

    const { running: firstRun } = await beginRun(adapter, engine, 'debug')
    const firstSettlement = adapter.waitForSettlement!()
    engine.debugger.emit('initialized')
    engine.debugger.emit('stopped', { threadId: 1 })
    adapter.stop()
    await firstRun
    await expect(firstSettlement).resolves.toEqual({ type: 'stopped' })

    const secondRun = adapter.start({ mode: 'run' })
    const secondSettlement = adapter.waitForSettlement!()
    expect(secondSettlement).not.toBe(firstSettlement)
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(2))
    await vi.advanceTimersByTimeAsync(100)

    expect(commands(engine, 'configurationDone')).toHaveLength(0)
    expect(commands(engine, 'stackTrace')).toHaveLength(0)

    engine.complete({ type: 'completed', exitCode: 0 })
    await secondRun
    await expect(secondSettlement).resolves.toEqual({
      type: 'completed',
      exitCode: 0,
    })
  })

  it('settles an automatically replaced run before starting its successor', async () => {
    const engine = new FakeEngine()
    const adapter = createSession()
    const exits: number[] = []
    engineCreate.mockResolvedValueOnce(engine)
    adapter.events.exit.subscribe((code) => exits.push(code))

    const { running: firstRun } = await beginRun(adapter, engine, 'run')
    const firstSettlement = adapter.waitForSettlement!()
    const secondRun = adapter.start({ mode: 'run' })
    const secondSettlement = adapter.waitForSettlement!()

    expect(secondSettlement).not.toBe(firstSettlement)
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(2))
    await firstRun
    await expect(firstSettlement).resolves.toEqual({ type: 'stopped' })

    engine.complete({ type: 'completed', exitCode: 4 })
    await secondRun
    await expect(secondSettlement).resolves.toEqual({
      type: 'completed',
      exitCode: 4,
    })
    expect(exits).toEqual([0, 4])
    expect(engine.stop).toHaveBeenCalledTimes(1)
  })

  it('reports resolved engine errors as failures instead of successful exits', async () => {
    const engine = new FakeEngine()
    const adapter = createSession()
    const exits: number[] = []
    const errors: string[] = []
    engineCreate.mockResolvedValueOnce(engine)
    adapter.events.exit.subscribe((code) => exits.push(code))
    adapter.events.stderr.subscribe((text) => errors.push(text))

    const { running } = await beginRun(adapter, engine, 'run')
    const settlement = adapter.waitForSettlement!()
    engine.complete({
      type: 'error',
      error: { type: 'EngineError', message: 'worker failed' },
    })
    await running

    expect(exits).toEqual([1])
    expect(errors.join('')).toContain('Runtime error: EngineError: worker failed')
    await expect(settlement).resolves.toEqual({
      type: 'error',
      error: { type: 'EngineError', message: 'worker failed' },
    })
  })

  it('settles engine initialization failures as typed errors exactly once', async () => {
    const adapter = createSession()
    const exits: number[] = []
    engineCreate.mockRejectedValueOnce(new TypeError('engine unavailable'))
    adapter.events.exit.subscribe((code) => exits.push(code))

    await adapter.prepare({ files: workspace, mode: 'run' })
    const running = adapter.start({ mode: 'run' })
    const settlement = adapter.waitForSettlement!()

    await expect(running).resolves.toBeUndefined()
    await expect(settlement).resolves.toEqual({
      type: 'error',
      error: { type: 'TypeError', message: 'engine unavailable' },
    })
    expect(adapter.waitForSettlement!()).toBe(settlement)
    expect(exits).toEqual([1])
  })

  it('flushes intercepted trailing output before publishing normal exit', async () => {
    const engine = new FakeEngine()
    const adapter = createSession()
    const events: string[] = []
    engineCreate.mockResolvedValueOnce(engine)
    adapter.events.stdout.subscribe((text) => events.push(`stdout:${text}`))
    adapter.events.exit.subscribe((code) => events.push(`exit:${code}`))

    await adapter.prepare({
      files: workspace,
      mode: 'run',
      streamInterceptor: {
        push: (stream, chunk) => {
          void stream
          return chunk === 'partial' ? '' : chunk
        },
        finish: () => 'partial',
      },
    })
    const running = adapter.start({ mode: 'run' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    engine.stdout.emit('partial')
    engine.complete({ type: 'completed', exitCode: 0 })
    await running

    expect(events.slice(-2)).toEqual(['stdout:partial', 'exit:0'])
  })

  it('decodes split multibyte output independently across stdout and stderr', async () => {
    const engine = new FakeEngine()
    const adapter = createSession()
    const stdout: string[] = []
    const stderr: string[] = []
    engineCreate.mockResolvedValueOnce(engine)
    adapter.events.stdout.subscribe((text) => stdout.push(text))
    adapter.events.stderr.subscribe((text) => stderr.push(text))

    const runningState = await beginRun(adapter, engine, 'run')
    const euro = new TextEncoder().encode('€')
    engine.stdout.emitBytes(euro.slice(0, 2))
    engine.stderr.emit('warning')
    engine.stdout.emitBytes(euro.slice(2))
    engine.complete({ type: 'completed', exitCode: 0 })
    await runningState.running

    expect(stdout.join('')).toContain('€')
    expect(stdout.join('')).not.toContain('�')
    expect(stderr.join('')).toContain('warning')
    expect(stderr.join('')).not.toContain('�')
  })

  it('discards an Engine.create result that resolves after disposal', async () => {
    const engine = new FakeEngine()
    const creation = deferred<unknown>()
    const adapter = createSession()
    const exits: number[] = []
    engineCreate.mockReturnValueOnce(creation.promise)
    adapter.events.exit.subscribe((code) => exits.push(code))

    await adapter.prepare({ files: workspace, mode: 'run' })
    const running = adapter.start({ mode: 'run' })
    await vi.waitFor(() => expect(engineCreate).toHaveBeenCalledTimes(1))
    adapter.dispose?.()
    const firstDisposal = adapter.disposeAndWait!()
    const repeatedDisposal = adapter.disposeAndWait!()
    let disposalSettled = false
    void firstDisposal.then(() => {
      disposalSettled = true
    })
    expect(repeatedDisposal).toBe(firstDisposal)
    await Promise.resolve()
    expect(disposalSettled).toBe(false)
    creation.resolve(engine)
    await running
    await expect(firstDisposal).resolves.toEqual({ type: 'stopped' })

    expect(engine.stop).toHaveBeenCalledTimes(1)
    expect(engine.run).not.toHaveBeenCalled()
    expect(exits).toEqual([])
    await expect(adapter.start({ mode: 'run' })).rejects.toThrow(
      'Cannot start a disposed runtime session',
    )
  })

  it('publishes debugResumed once from a successful resume command', async () => {
    vi.useFakeTimers()
    const engine = new FakeEngine()
    const adapter = createSession()
    const resumed = vi.fn()
    engineCreate.mockResolvedValueOnce(engine)
    engine.debugger.responder = ({ command }) => {
      if (command === 'stackTrace') {
        return {
          success: true,
          body: {
            stackFrames: [
              { id: 1, name: 'main', line: 1, source: { path: '/main.cpp' } },
            ],
          },
        }
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } }
      return { success: true }
    }
    adapter.events.debugResumed.subscribe(resumed)

    const { running } = await beginRun(adapter, engine, 'debug')
    engine.debugger.emit('stopped', { threadId: 1 })
    await vi.advanceTimersByTimeAsync(0)
    await adapter.stepOver()
    await adapter.stepOver()

    expect(commands(engine, 'next')).toHaveLength(1)
    expect(resumed).toHaveBeenCalledTimes(1)
    // Current built-in adapters do not emit this, but ignore a future/late
    // event so one user command still produces one public transition.
    engine.debugger.emit('continued')
    expect(resumed).toHaveBeenCalledTimes(1)

    engine.complete({ type: 'completed', exitCode: 0 })
    await running
  })

  it('rejects active C++ breakpoint edits without mutating accepted breakpoints', async () => {
    const engine = new FakeEngine()
    const adapter = createSession()
    const diagnostics = vi.fn()
    const validated = vi.fn()
    const stderr: string[] = []
    const message =
      'Stop the current debug session before changing breakpoints; this runtime cannot replace them while execution is active.'
    engineCreate.mockResolvedValueOnce(engine)
    adapter.events.diagnostic.subscribe(diagnostics)
    adapter.events.breakpointsValidated.subscribe(validated)
    adapter.events.stderr.subscribe((text) => stderr.push(text))

    await adapter.setBreakpoints('/workspace/main.cpp', [2])
    const { running: firstRun } = await beginRun(adapter, engine, 'debug')
    engine.debugger.emit('initialized')
    await vi.waitFor(() => expect(commands(engine, 'configurationDone')).toHaveLength(1))

    await expect(
      adapter.setBreakpoints('/workspace/main.cpp', [3]),
    ).rejects.toThrow(message)
    expect(commands(engine, 'setBreakpoints')).toHaveLength(1)
    expect(validated).toHaveBeenCalledExactlyOnceWith({
      file: '/workspace/main.cpp',
      lines: [2],
    })
    expect(diagnostics).toHaveBeenCalledExactlyOnceWith({
      message,
      severity: 'warning',
      phase: 'execution',
      mode: 'debug',
    })
    expect(stderr.join('')).toContain(message)

    adapter.stop()
    await firstRun

    // Starting again without an edit proves the rejected value never replaced
    // the accepted map.
    const { running: secondRun } = await beginRun(adapter, engine, 'debug')
    engine.debugger.emit('initialized')
    await vi.waitFor(() => expect(commands(engine, 'configurationDone')).toHaveLength(2))
    expect(commands(engine, 'setBreakpoints')[1]?.arguments).toEqual({
      source: { path: '/main.cpp' },
      breakpoints: [{ line: 2 }],
    })
    adapter.stop()
    await secondRun

    // Once idle, the same edit is accepted and used by the following session.
    await expect(
      adapter.setBreakpoints('/workspace/main.cpp', [3]),
    ).resolves.toBeUndefined()
    const { running: thirdRun } = await beginRun(adapter, engine, 'debug')
    engine.debugger.emit('initialized')
    await vi.waitFor(() => expect(commands(engine, 'configurationDone')).toHaveLength(3))
    expect(commands(engine, 'setBreakpoints')[2]?.arguments).toEqual({
      source: { path: '/main.cpp' },
      breakpoints: [{ line: 3 }],
    })

    engine.complete({ type: 'completed', exitCode: 0 })
    await thirdRun
  })

  it('merges editor breakpoints with two owner-isolated overlays without publishing overlay lines', async () => {
    const engine = new FakeEngine()
    const adapter = createSession()
    const ownerA = {}
    const ownerB = {}
    const validated: { file: string; lines: number[] }[] = []
    engineCreate.mockResolvedValueOnce(engine)
    engine.debugger.responder = ({ command, arguments: args }) => {
      if (command !== 'setBreakpoints') return { success: true }
      const requested = (args?.breakpoints ?? []) as { line: number }[]
      return {
        success: true,
        body: {
          breakpoints: requested.map(({ line }) => ({
            verified: true,
            line: line === 2 ? 3 : line,
          })),
        },
      }
    }
    adapter.events.breakpointsValidated.subscribe((event) => validated.push(event))

    await adapter.setBreakpoints('/workspace/main.cpp', [2])
    await adapter.replaceBreakpointOverlay!(ownerA, {
      '/workspace/main.cpp': [4, 2],
    })
    await adapter.replaceBreakpointOverlay!(ownerB, {
      '/workspace/main.cpp': [6],
    })
    const { running: firstRun } = await beginRun(adapter, engine, 'debug')
    engine.debugger.emit('initialized')
    await vi.waitFor(() => expect(commands(engine, 'configurationDone')).toHaveLength(1))

    expect(commands(engine, 'setBreakpoints')[0]?.arguments).toEqual({
      source: { path: '/main.cpp' },
      breakpoints: [{ line: 2 }, { line: 4 }, { line: 6 }],
    })
    expect(validated).toEqual([{
      file: '/workspace/main.cpp',
      lines: [3],
    }])
    engine.complete({ type: 'completed', exitCode: 0 })
    await firstRun

    await adapter.clearBreakpointOverlay!(ownerA)
    const { running: secondRun } = await beginRun(adapter, engine, 'debug')
    engine.debugger.emit('initialized')
    await vi.waitFor(() => expect(commands(engine, 'configurationDone')).toHaveLength(2))
    expect(commands(engine, 'setBreakpoints')[1]?.arguments).toEqual({
      source: { path: '/main.cpp' },
      breakpoints: [{ line: 3 }, { line: 6 }],
    })

    engine.complete({ type: 'completed', exitCode: 0 })
    await secondRun
  })

  it('clears an empty-replaced overlay through the Python adapter reset lifecycle', async () => {
    const firstEngine = new FakeEngine()
    const adapter = pythonRuntimeProvider.createSession()
    const owner = {}
    sessions.push(adapter)
    engineCreate.mockResolvedValueOnce(firstEngine)

    await adapter.prepare({
      files: { '/workspace/main.py': 'print("overlay")' },
      mode: 'debug',
      entrypoint: '/workspace/main.py',
    })
    await adapter.replaceBreakpointOverlay!(owner, {
      '/workspace/main.py': [1],
    })
    const firstRun = adapter.start({ mode: 'debug' })
    await vi.waitFor(() => expect(firstEngine.run).toHaveBeenCalledTimes(1))
    firstEngine.debugger.emit('initialized')
    await vi.waitFor(() => (
      expect(commands(firstEngine, 'configurationDone')).toHaveLength(1)
    ))
    expect(commands(firstEngine, 'setBreakpoints')[0]?.arguments).toEqual({
      source: { path: '/main.py' },
      breakpoints: [{ line: 1 }],
    })
    firstEngine.complete({ type: 'completed', exitCode: 0 })
    await firstRun

    await adapter.replaceBreakpointOverlay!(owner, {})
    expect(firstEngine.stop).toHaveBeenCalledTimes(1)

    const secondEngine = new FakeEngine()
    engineCreate.mockResolvedValueOnce(secondEngine)
    const secondRun = adapter.start({ mode: 'debug' })
    await vi.waitFor(() => expect(secondEngine.run).toHaveBeenCalledTimes(1))
    secondEngine.debugger.emit('initialized')
    await vi.waitFor(() => (
      expect(commands(secondEngine, 'configurationDone')).toHaveLength(1)
    ))
    expect(commands(secondEngine, 'setBreakpoints')[0]?.arguments).toEqual({
      source: { path: '/main.py' },
      breakpoints: [],
    })
    secondEngine.complete({ type: 'completed', exitCode: 0 })
    await secondRun

    await adapter.disposeAndWait!()
    await expect(adapter.replaceBreakpointOverlay!(owner, {
      '/workspace/main.py': [1],
    })).rejects.toThrow('disposed runtime session')
    await expect(adapter.clearBreakpointOverlay!(owner)).rejects.toThrow(
      'disposed runtime session',
    )
  })

  it('bounds overlays with the provider quota and isolates the same owner token per session', async () => {
    const firstEngine = new FakeEngine()
    const secondEngine = new FakeEngine()
    const first = pythonRuntimeProvider.createSession()
    const second = pythonRuntimeProvider.createSession()
    const owner = {}
    sessions.push(first, second)
    engineCreate.mockResolvedValueOnce(firstEngine).mockResolvedValueOnce(secondEngine)

    await expect(first.replaceBreakpointOverlay!(owner, {
      [`/workspace/${'\u{10000}'.repeat(900)}.py`]: [1],
    })).rejects.toThrow(/accepts at most 3500/)
    await first.replaceBreakpointOverlay!(owner, { '/workspace/main.py': [2] })
    for (const invalidPath of [
      'relative.py',
      '/sysroot/private.py',
      '/workspace/../outside.py',
      '/workspace/a//b.py',
      '/workspace/nul\0.py',
    ]) {
      await expect(first.replaceBreakpointOverlay!(owner, {
        [invalidPath]: [1],
      })).rejects.toThrow(/Breakpoint (?:overlay|path)|Workspace file path/u)
    }
    await Promise.all([
      first.prepare({
        files: { '/workspace/main.py': 'print("first")' },
        mode: 'debug',
        entrypoint: '/workspace/main.py',
      }),
      second.prepare({
        files: { '/workspace/main.py': 'print("second")' },
        mode: 'debug',
        entrypoint: '/workspace/main.py',
      }),
    ])
    const firstRun = first.start({ mode: 'debug' })
    await vi.waitFor(() => expect(firstEngine.run).toHaveBeenCalledTimes(1))
    const secondRun = second.start({ mode: 'debug' })
    await vi.waitFor(() => expect(secondEngine.run).toHaveBeenCalledTimes(1))
    firstEngine.debugger.emit('initialized')
    secondEngine.debugger.emit('initialized')
    await vi.waitFor(() => {
      expect(commands(firstEngine, 'configurationDone')).toHaveLength(1)
      expect(commands(secondEngine, 'configurationDone')).toHaveLength(1)
    })

    expect(commands(firstEngine, 'setBreakpoints')[0]?.arguments).toEqual({
      source: { path: '/main.py' },
      breakpoints: [{ line: 2 }],
    })
    expect(commands(secondEngine, 'setBreakpoints')[0]?.arguments).toEqual({
      source: { path: '/main.py' },
      breakpoints: [],
    })
    firstEngine.complete({ type: 'completed', exitCode: 0 })
    secondEngine.complete({ type: 'completed', exitCode: 0 })
    await Promise.all([firstRun, secondRun])
  })

  it('accepts 1,024-code-point breakpoint paths and rejects 1,025 atomically', async () => {
    const engine = new FakeEngine()
    const adapter = pythonRuntimeProvider.createSession()
    const owner = {}
    const fileAtLimit = `/workspace/${'b'.repeat(1010)}.py`
    const fileOverLimit = `/workspace/${'b'.repeat(1011)}.py`
    sessions.push(adapter)
    engineCreate.mockResolvedValueOnce(engine)

    expect([...fileAtLimit]).toHaveLength(1024)
    expect([...fileOverLimit]).toHaveLength(1025)
    await adapter.setBreakpoints(fileAtLimit, [2])
    await adapter.setBreakpoints('/workspace/cafe\u0301.py', [6])
    await adapter.setBreakpoints('/workspace/caf\u00e9.py', [7])
    await adapter.replaceBreakpointOverlay!(owner, { [fileAtLimit]: [3] })
    await expect(adapter.setBreakpoints(fileOverLimit, [4])).rejects.toThrow(/oversized/)
    await expect(adapter.setBreakpoints('/sysroot/private.py', [4])).rejects.toThrow(
      /below \/workspace/,
    )
    await expect(adapter.replaceBreakpointOverlay!(owner, {
      [fileOverLimit]: [5],
    })).rejects.toThrow(/oversized/)
    await expect(adapter.replaceBreakpointOverlay!(owner, {
      '/workspace/cafe\u0301.py': [8],
    })).rejects.toThrow(/canonical/)

    await adapter.prepare({
      files: { '/workspace/main.py': 'print("bounded")' },
      mode: 'debug',
      entrypoint: '/workspace/main.py',
    })
    const running = adapter.start({ mode: 'debug' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    engine.debugger.emit('initialized')
    await vi.waitFor(() => expect(commands(engine, 'configurationDone')).toHaveLength(1))
    expect(commands(engine, 'setBreakpoints').map(({ arguments: args }) => args)).toEqual([
      {
        source: { path: fileAtLimit.slice('/workspace'.length) },
        breakpoints: [{ line: 2 }, { line: 3 }],
      },
      {
        source: { path: '/caf\u00e9.py' },
        breakpoints: [{ line: 7 }],
      },
    ])

    engine.complete({ type: 'completed', exitCode: 0 })
    await running
  })

  it('rejects an over-quota editor-plus-multiple-owner aggregate atomically', async () => {
    const engine = new FakeEngine()
    const adapter = pythonRuntimeProvider.createSession()
    const ownerA = {}
    const ownerB = {}
    const editorFile = `/workspace/${'e'.repeat(1_000)}.py`
    const ownerAFile = `/workspace/${'a'.repeat(1_000)}.py`
    const rejectedOwnerBFile = `/workspace/${'\u{10000}'.repeat(700)}.py`
    sessions.push(adapter)
    engineCreate.mockResolvedValueOnce(engine)

    await adapter.setBreakpoints(editorFile, [1])
    await adapter.replaceBreakpointOverlay!(ownerA, { [ownerAFile]: [2] })
    await adapter.replaceBreakpointOverlay!(ownerB, { '/workspace/b.py': [3] })
    await expect(adapter.replaceBreakpointOverlay!(ownerB, {
      [rejectedOwnerBFile]: [4],
    })).rejects.toThrow(/accepts at most 3500/)

    await adapter.prepare({
      files: { '/workspace/main.py': 'print("quota")' },
      mode: 'debug',
      entrypoint: '/workspace/main.py',
    })
    const running = adapter.start({ mode: 'debug' })
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1))
    engine.debugger.emit('initialized')
    await vi.waitFor(() => expect(commands(engine, 'configurationDone')).toHaveLength(1))

    const configured = commands(engine, 'setBreakpoints').map(({ arguments: args }) => ({
      file: (args?.source as { path?: string } | undefined)?.path,
      lines: (args?.breakpoints as { line: number }[]).map(({ line }) => line),
    }))
    expect(configured).toEqual(expect.arrayContaining([
      { file: editorFile.slice('/workspace'.length), lines: [1] },
      { file: ownerAFile.slice('/workspace'.length), lines: [2] },
      { file: '/b.py', lines: [3] },
    ]))
    expect(configured).toHaveLength(3)

    engine.complete({ type: 'completed', exitCode: 0 })
    await running
  })

  it('keeps the ordinary non-overlay breakpoint configuration unchanged', async () => {
    const engine = new FakeEngine()
    const adapter = createSession()
    engineCreate.mockResolvedValueOnce(engine)
    await adapter.setBreakpoints('/workspace/main.cpp', [8, 3, 8])

    const { running } = await beginRun(adapter, engine, 'debug')
    engine.debugger.emit('initialized')
    await vi.waitFor(() => expect(commands(engine, 'configurationDone')).toHaveLength(1))
    expect(commands(engine, 'setBreakpoints')[0]?.arguments).toEqual({
      source: { path: '/main.cpp' },
      breakpoints: [{ line: 3 }, { line: 8 }],
    })
    engine.complete({ type: 'completed', exitCode: 0 })
    await running
  })
})
