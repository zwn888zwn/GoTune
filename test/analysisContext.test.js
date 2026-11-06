'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { buildAnalysisContext } = require('../out/analysisContext');

function input(overrides = {}) {
  return {
    runtime: { status: 'idle' }, testProfiling: false,
    workspaceFolders: [{ name: 'app', directory: '/workspace/app' }],
    goExecution: { goExecutable: '/sdk/go/bin/go', buildFlags: ['-tags=integration'],
      programArguments: ['--port=9000'], environmentKeys: ['GOROOT', 'DATABASE_PASSWORD'] },
    launchConfigurations: [], scenarios: [], sourcePathMappings: { '/build/app': '/workspace/app' },
    defaultCaptureSeconds: 3,
    ...overrides
  };
}

test('idle, starting and stopping targets never advertise stale authenticated URLs', () => {
  for (const status of ['idle', 'starting', 'stopping']) {
    const result = buildAnalysisContext(input({ runtime: {
      status, pprofUrl: 'http://127.0.0.1:3456/debug/pprof/?token=stale'
    } }));
    assert.equal(result.target.status, status);
    assert.equal(result.collection.status, 'no_managed_endpoint');
    assert.deepEqual(result.collection.endpoints, []);
    assert.doesNotMatch(JSON.stringify(result), /token=stale/);
  }
});

test('live endpoints preserve the token and report actual target and sampling state', () => {
  const result = buildAnalysisContext(input({ remoteName: 'ssh-remote', runtime: {
    status: 'running', pid: 4321, startedAt: 123, targetIdentity: 'launch:app:dev',
    target: { directory: '/workspace/app/cmd', importPath: 'example/app/cmd' },
    pprofUrl: 'http://127.0.0.1:3456/debug/pprof/?token=a%26b',
    contentionProfilesEnabled: false
  } }));
  assert.equal(result.target.identity, 'launch:app:dev');
  assert.equal(result.target.directory, '/workspace/app/cmd');
  assert.equal(result.target.pid, 4321);
  assert.equal(result.workspace.remoteName, 'ssh-remote');
  assert.equal(result.collection.status, 'endpoint_available');
  const cpu = result.collection.endpoints.find(item => item.kind === 'cpu');
  assert.equal(new URL(cpu.url).pathname, '/debug/pprof/profile');
  assert.equal(new URL(cpu.url).searchParams.get('seconds'), '3');
  assert.equal(new URL(cpu.url).searchParams.get('token'), 'a&b');
  const heap = result.collection.endpoints.find(item => item.kind === 'heap');
  assert.equal(new URL(heap.url).searchParams.get('gc'), '1');
  for (const kind of ['mutex', 'block']) {
    const endpoint = result.collection.endpoints.find(item => item.kind === kind);
    assert.equal(endpoint.available, false);
    assert.equal(endpoint.url, undefined);
  }
  assert.match(result.collection.access.networkScope, /workspace extension host/);
});

test('a manual recording excludes competing CPU requests while other endpoints remain available', () => {
  const result = buildAnalysisContext(input({
    cpuRecordingStartedAt: 100, testProfiling: true,
    runtime: { status: 'running', pprofUrl: 'http://127.0.0.1:3456/debug/pprof/?token=live', contentionProfilesEnabled: true }
  }));
  const cpu = result.collection.endpoints.find(item => item.kind === 'cpu');
  assert.equal(cpu.available, false);
  assert.equal(cpu.url, undefined);
  assert.equal(result.target.cpuRecordingStartedAt, 100);
  assert.equal(result.target.testProfiling, true);
  assert.equal(result.collection.endpoints.find(item => item.kind === 'mutex').available, true);
});

test('configured launches, current test and manual scenarios remain references, not invented running workloads', () => {
  const scenarios = [{
    id: 'manual', name: 'checkout request', target: 'example/api', targetDirectory: '/workspace/app/api',
    workloadKind: 'manual', warmupSeconds: 5, captureSeconds: 10, captureKinds: ['cpu'],
    problem: 'cpu', successMetrics: ['latency'], createdAt: 1, updatedAt: 1,
    runs: [{ metrics: { large: 'history-must-not-be-copied' } }]
  }, {
    id: 'bench', name: 'parse', workloadKind: 'benchmark', workload: '^BenchmarkParse$',
    benchmarkCount: 5, benchmarkTime: '1s', warmupSeconds: 0, captureSeconds: 0,
    captureKinds: ['cpu'], problem: 'cpu', successMetrics: ['ns/op'], createdAt: 1, updatedAt: 1
  }];
  const state = input({ scenarios,
    workspaceFile: '/workspace/dev.code-workspace',
    activeEditor: { file: '/workspace/app/parse_test.go', isGoFile: true, isTestFile: true, isMainPackage: false },
    launchConfigurations: [{ name: 'Dev', workspaceFolder: '/workspace/app', program: '${workspaceFolder}/cmd/api' }]
  });
  const before = JSON.stringify(state);
  const result = buildAnalysisContext(state);
  assert.equal(result.target.status, 'idle');
  assert.equal(result.startOptions.test.file, '/workspace/app/parse_test.go');
  assert.equal(result.startOptions.launch.configurations[0].program, '${workspaceFolder}/cmd/api');
  assert.equal(result.scenarios[0].requiresUserReproduction, true);
  assert.equal(result.scenarios[1].workload, '^BenchmarkParse$');
  assert.equal(result.scenarios[1].benchmarkCount, 5);
  assert.equal(result.scenarios[1].requiresUserReproduction, false);
  assert.doesNotMatch(JSON.stringify(result), /history-must-not-be-copied/);
  assert.equal(JSON.stringify(state), before);
});

test('bounds default timed requests and returns source mappings without fabricating an endpoint', () => {
  const result = buildAnalysisContext(input({ defaultCaptureSeconds: NaN }));
  assert.equal(result.collection.defaultCaptureSeconds, 10);
  assert.equal(result.goExecution.goExecutable, '/sdk/go/bin/go');
  assert.equal(result.sourcePathMappings['/build/app'], '/workspace/app');
  assert.equal(result.collection.endpoints.length, 0);
  assert.equal(buildAnalysisContext(input({ defaultCaptureSeconds: 10000 })).collection.defaultCaptureSeconds, 300);
});
