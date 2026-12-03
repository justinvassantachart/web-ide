import { imageSha256, type WorkspaceAssetPort } from 'web-ide/assets'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  initWebIDETheme,
  type IDEPlugin,
  type IDEWorkspacePersistence,
  type WebIDEConfiguration,
  type WebIDEHost,
  type WorkspaceFiles,
} from 'web-ide'
import { cppRuntimePlugin, createCppRuntimeProvider, pythonRuntimePlugin } from 'web-ide/runtimes'
import { cppTestingPlugin, pythonTestingPlugin, testingPlugin } from 'web-ide/testing'
import { canvasPlugin, coreWorkbenchPlugin } from 'web-ide/plugins'
import { ExampleApplication } from './ExampleApplication'
import { ExecutionSourceProbe } from './ExecutionSourceProbe'
import { overflowWorkspaceFiles } from './overflow-fixture'
import {
  LayoutBrowserFixture,
  type LayoutBrowserMode,
} from './LayoutBrowserFixture'
import 'web-ide/styles.css'
import cppReferencedObjectsSource from '../../../tests/browser/fixtures/cpp-referenced-objects.cpp?raw'

const searchParams = new URLSearchParams(window.location.search)
const showImageWorkspaceProbe = searchParams.get('workspace-probe') === 'images'
const useCppRuntime = searchParams.get('runtime') === 'cpp'
const showCppReferenceGraph = useCppRuntime && searchParams.get('cppReferenceGraph') === '1'
const showBuildStatusFixture = useCppRuntime && searchParams.get('build-status') === 'multi-file'
const useCppTests = useCppRuntime && ['framework', 'timeout'].includes(searchParams.get('tests') ?? '')
const useTimeoutTest = useCppRuntime && searchParams.get('tests') === 'timeout'
const useFailingPythonTest = searchParams.get('tests') === 'failing'
const useExecutionOnlyResource = searchParams.get('resources') === 'execution-only'
const showLifecycleProbe = searchParams.get('lifecycle') === 'probe'
const showExecutionSourceProbe = searchParams.get('source') === 'probe'
const showOPFSHierarchyProbe = searchParams.get('workspace-probe') === 'opfs-hierarchy'
const showUploadHostProbe = searchParams.get('workspace-probe') === 'upload-host'
const showOverflowProbe = searchParams.get('workspace-probe') === 'overflow'
const layoutMode = searchParams.get('layout') as LayoutBrowserMode | null

const buildStatusRuntimePlugin: IDEPlugin = {
  id: 'web-ide.example.build-status-runtime',
  contributes: {
    runtimeProviders: [createCppRuntimeProvider({
      cpp: {
        scope: { accountId: 'basic-example', projectId: 'build-status' },
        objectCache: true,
        retainWorker: true,
        cacheCompilerModule: true,
      },
    })],
  },
}

const executionOnlyResourcePlugin: IDEPlugin = {
  id: 'web-ide.example.execution-resource',
  contributes: {
    resources: [{
      id: 'web-ide.example.execution-resource.files',
      scope: 'execution-only',
      files: {
        '/protected_support.py': [
          'def protected_message():',
          '    return "Execution-only resource loaded"',
        ].join('\n'),
      },
    }],
  },
}

const executionSourceProbePlugin: IDEPlugin = {
  id: 'web-ide.example.execution-source-probe',
  contributes: {
    activities: [{
      id: 'web-ide.example.execution-source-probe.activity',
      title: 'Execution and source',
      icon: 'debug-alt-small',
      component: ExecutionSourceProbe,
      order: 10,
    }],
  },
}

const configuration: WebIDEConfiguration = useCppRuntime
  ? {
      runtimeProvider: 'web-ide.runtime.cpp',
      testing: { timeoutMs: useTimeoutTest ? 200 : 60000 },
      brand: 'WEB·IDE',
      ...(showBuildStatusFixture ? { initialLayout: { panelContentPercent: 60 } } : {}),
      plugins: [
        showBuildStatusFixture ? buildStatusRuntimePlugin : cppRuntimePlugin,
        cppTestingPlugin,
        testingPlugin,
        ...(useExecutionOnlyResource ? [executionOnlyResourcePlugin] : []),
        coreWorkbenchPlugin,
        canvasPlugin,
      ],
    }
  : {
      runtimeProvider: 'web-ide.runtime.python',
      testProvider: 'web-ide.testing.python-unittest',
      brand: 'WEB·IDE',
      plugins: [
        pythonRuntimePlugin,
        pythonTestingPlugin,
        ...(useExecutionOnlyResource ? [executionOnlyResourcePlugin] : []),
        ...(showExecutionSourceProbe ? [executionSourceProbePlugin] : []),
        coreWorkbenchPlugin,
        canvasPlugin,
        testingPlugin,
      ],
    }

const initialFiles: WorkspaceFiles = showOPFSHierarchyProbe || showUploadHostProbe
  ? { '/workspace/node/child.cpp': 'initial child\n' }
  : showOverflowProbe
    ? overflowWorkspaceFiles
  : useCppRuntime
    ? {
      ...(showBuildStatusFixture ? {
        '/workspace/helpers.cpp': [
          'int doubleValue(int value) {',
          '    return value * 2;',
          '}',
        ].join('\n'),
      } : {}),
      ...(useCppTests ? { '/workspace/tests.cpp': useTimeoutTest
        ? '#include "webide_test.h"\nSTUDENT_TEST("infinite loop") { while (true) {} }'
        : [
          '#include "webide_test.h"',
          '#include <stdexcept>',
          'int doubleValue(int);',
          'PROVIDED_TEST("numeric provided") { EXPECT_EQUAL(doubleValue(3), 6); EXPECT_EQUAL(0.1 + 0.2, 0.3); }',
          'STUDENT_TEST("assertion detail") { EXPECT_EQUAL(2, 3); }',
          'STUDENT_TEST("exception detail") { throw std::runtime_error("expected boom"); }',
          '#define WRAPPED_TEST(name) STUDENT_TEST(name)',
          'WRAPPED_TEST("runtime macro") { EXPECT_NO_ERROR(doubleValue(1)); }',
          '#if 0',
          'STUDENT_TEST("inactive test") {}',
          '#endif',
        ].join('\n') } : {}),
      '/workspace/main.cpp': showCppReferenceGraph ? cppReferencedObjectsSource : [
        '#include <iostream>',
        '',
        ...(showBuildStatusFixture ? ['int doubleValue(int value);'] : [
          'int doubleValue(int value) {',
          '    int result = value * 2;',
          '    return result;',
          '}',
        ]),
        '',
        'int main() {',
        '    int seed = 5;',
        '    int answer = doubleValue(seed);',
        '    std::cout << "Double " << seed << " is " << answer << "\\n";',
        '    return 0;',
        '}',
      ].join('\n'),
    }
  : useExecutionOnlyResource
    ? {
        '/workspace/main.py': [
          'from protected_support import protected_message',
          '',
          'print(protected_message())',
        ].join('\n'),
      }
    : {
        '/workspace/main.py': [
          'from helpers import double',
          '',
          'seed = 5',
          'answer = double(seed)',
          'print(f"Double {seed} is {answer}")',
          '',
          'def fail_from_main():',
          '    raise ValueError("failure from user main")',
        ].join('\n'),
        '/workspace/helpers.py': [
          'def double(value):',
          '    result = value * 2',
          '    return result',
        ].join('\n'),
        ...(showExecutionSourceProbe
          ? { '/workspace/caf\u00e9.py': 'print("canonical path")' }
          : {}),
        '/workspace/test_helpers.py': useFailingPythonTest
          ? [
              'import unittest',
              '',
              'from main import fail_from_main',
              '',
              '',
              'class MainLocationTests(unittest.TestCase):',
              '    def test_failure_location(self):',
              '        fail_from_main()',
            ].join('\n')
          : [
              'import unittest',
              '',
              'from helpers import double',
              '',
              '',
              'class DoubleTests(unittest.TestCase):',
              '    def test_double(self):',
              '        self.assertEqual(double(6), 12)',
            ].join('\n'),
      }

const workspaceId = showOPFSHierarchyProbe
  ? searchParams.get('workspace-id') ?? 'browser-opfs-hierarchy-v1'
  : showOverflowProbe
    ? 'basic-example-overflow-v1'
  : useCppRuntime
    ? showBuildStatusFixture ? 'basic-example-cpp-build-status-v1'
      : showCppReferenceGraph ? 'basic-example-cpp-reference-graph-v1'
      : `basic-example-cpp-v2-${searchParams.get('tests') ?? 'ordinary'}`
    : showExecutionSourceProbe
      ? 'basic-example-python-execution-source-v1'
      : useFailingPythonTest
    ? 'basic-example-python-failing-v1'
    : useExecutionOnlyResource
      ? 'basic-example-python-execution-resource-v1'
      : 'basic-example-python-v3'

const lifecycleEvents: string[] = []
const lifecyclePersistence: IDEWorkspacePersistence = {
  save(files, context) {
    lifecycleEvents.push(
      `save:r${context.revision}:${context.reason}:${Object.keys(files).sort().join(',')}`,
    )
  },
  flush() {
    lifecycleEvents.push('flush')
  },
  dispose() {
    lifecycleEvents.push('dispose')
  },
}

const host: WebIDEHost = {
  workspace: {
    id: workspaceId,
    localCache: showOPFSHierarchyProbe ? 'opfs' : 'memory',
    initialFiles,
    ...(showLifecycleProbe ? { persistence: lifecyclePersistence } : {}),
  },
}

if (showUploadHostProbe) {
  const key = searchParams.get('workspace-id') ?? 'example-upload-host'
  const saved = localStorage.getItem(key)
  host.workspace = {
    id: key,
    localCache: 'memory',
    initialFiles: saved ? JSON.parse(saved) : initialFiles,
    persistence: { save(files) { localStorage.setItem(key, JSON.stringify(files)) } },
  }
}

if (showImageWorkspaceProbe) {
  const bytesById = new Map<string, Uint8Array>()
  const assets: WorkspaceAssetPort = {
    async stage({ path, bytes, mediaType }) {
      const sha256 = await imageSha256(bytes)
      bytesById.set(sha256, new Uint8Array(bytes))
      return { path, sha256, blobId: sha256, mediaType, byteLength: bytes.length }
    },
    async read(ref) {
      const bytes = bytesById.get(ref.blobId)
      if (!bytes) throw new Error('Fixture image missing')
      return new Uint8Array(bytes)
    },
  }
  host.workspace = {
    id: 'image-workspace-fixture', localCache: 'memory', assets,
    initialBreakpoints: { '/workspace/main.py': [1] },
    initialDocument: { schemaVersion: 2, files: [{ path: '/workspace/main.py', content: 'data = open("photo.png", "rb").read()\nassert data[:8] == bytes([137, 80, 78, 71, 13, 10, 26, 10])\nprint("PNG bytes loaded:", len(data))\n' }], assets: [] },
    documentPersistence: { save(document) {
      (window as typeof window & { __imageWorkspaceSaved?: unknown }).__imageWorkspaceSaved = structuredClone(document)
    } },
  }
}

initWebIDETheme()
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {layoutMode === 'redesign'
      || layoutMode === 'source-editor'
      || layoutMode === 'custom'
      || layoutMode === 'invalid'
      || layoutMode === 'invalid-activity'
      || layoutMode === 'multiple'
      || layoutMode === 'remount'
      || layoutMode === 'unavailable'
      ? (
          <LayoutBrowserFixture
            mode={layoutMode}
            configuration={configuration}
            host={host}
          />
        )
      : (
          <ExampleApplication
            configuration={configuration}
            host={host}
            lifecycleEvents={lifecycleEvents}
            showLifecycleProbe={showLifecycleProbe}
            exposeWorkspaceProbe={showOPFSHierarchyProbe || showUploadHostProbe || showExecutionSourceProbe || showImageWorkspaceProbe || showOverflowProbe}
          />
        )}
  </StrictMode>,
)
