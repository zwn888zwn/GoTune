import type { PerformanceScenario } from './model';
import type { RunnerSnapshot } from './runner';
import { buildProfileUrl } from './profileUrl';

export interface AnalysisContextInput {
  runtime: RunnerSnapshot;
  cpuRecordingStartedAt?: number;
  testProfiling: boolean;
  remoteName?: string;
  workspaceFolders: Array<{ name: string; directory: string }>;
  workspaceFile?: string;
  activeEditor?: { file: string; isGoFile: boolean; isTestFile: boolean; isMainPackage: boolean };
  goExecution: {
    goExecutable: string;
    buildFlags: string[];
    programArguments: string[];
    environmentKeys: string[];
  };
  launchConfigurations: Array<{
    name: string;
    workspaceFolder: string;
    program?: string;
    cwd?: string;
    mode?: string;
  }>;
  scenarios: readonly PerformanceScenario[];
  sourcePathMappings: Record<string, string>;
  defaultCaptureSeconds: number;
}

export function buildAnalysisContext(input: AnalysisContextInput) {
  const runtime = input.runtime;
  const running = runtime.status === 'running';
  const seconds = Number.isFinite(input.defaultCaptureSeconds)
    ? Math.max(1, Math.min(300, Math.round(input.defaultCaptureSeconds))) : 10;
  const recording = input.cpuRecordingStartedAt !== undefined;
  // Only the live runner owns a usable authenticated endpoint. Historical
  // profile sources can point at a dead process or an unrelated server.
  const baseUrl = running ? runtime.pprofUrl : undefined;
  const endpoints = baseUrl ? [
    {
      kind: 'cpu', endpoint: `profile?seconds=${seconds}`,
      available: !recording,
      note: recording ? 'A manual CPU recording is in progress. Do not start another CPU profile or stop the user recording.'
        : 'Timed CPU profile. Reproduce the workload during this request.'
    },
    { kind: 'heap', endpoint: 'heap?gc=1', available: true, note: 'Forces GC before taking a live-heap snapshot.' },
    { kind: 'allocations', endpoint: `allocs?seconds=${seconds}`, available: true, note: 'Allocation delta over the capture window.' },
    { kind: 'goroutines', endpoint: 'goroutine?debug=2', available: true, note: 'Text goroutine stacks; not a pprof protobuf.' },
    { kind: 'mutex', endpoint: `mutex?seconds=${seconds}`, available: !!runtime.contentionProfilesEnabled,
      note: runtime.contentionProfilesEnabled ? 'Contention attributed to unlock stacks.' : 'Contention sampling is disabled for this run; enabling it requires a target restart.' },
    { kind: 'block', endpoint: `block?seconds=${seconds}`, available: !!runtime.contentionProfilesEnabled,
      note: runtime.contentionProfilesEnabled ? 'Blocking delay attributed to blocking stacks.' : 'Contention sampling is disabled for this run; enabling it requires a target restart.' },
    { kind: 'trace', endpoint: `trace?seconds=${seconds}`, available: true, note: 'Go runtime execution trace; analyze with go tool trace, not go tool pprof.' }
  ].map(({ endpoint, available, ...entry }) => ({
    ...entry, available, url: available ? buildProfileUrl(baseUrl, endpoint) : undefined
  })) : [];

  return {
    status: 'ok',
    workspace: {
      folders: input.workspaceFolders,
      workspaceFile: input.workspaceFile,
      remoteName: input.remoteName,
      activeEditor: input.activeEditor
    },
    target: {
      status: runtime.status,
      identity: runtime.targetIdentity ?? runtime.target?.importPath,
      directory: runtime.target?.directory,
      importPath: runtime.target?.importPath,
      pid: runtime.pid,
      startedAt: runtime.startedAt,
      cpuRecordingStartedAt: input.cpuRecordingStartedAt,
      testProfiling: input.testProfiling,
      contentionProfilesEnabled: runtime.contentionProfilesEnabled
    },
    collection: {
      status: baseUrl ? 'endpoint_available' : 'no_managed_endpoint',
      defaultCaptureSeconds: seconds,
      endpoints,
      access: baseUrl ? {
        method: 'GET',
        authentication: 'URLs already contain the current process token; preserve their query parameters. Do not copy these temporary access URLs into reports or source files.',
        networkScope: 'Use a terminal on the VS Code workspace extension host. A localhost URL on an SSH/container host is not localhost on your desktop.',
        lifetime: 'Valid only for this running instance. Refresh context after restart. Endpoints have not been probed by this tool.'
      } : undefined,
      note: baseUrl ? undefined
        : 'No live GoTune-managed pprof address is known. This does not establish whether an independently started service is running. Historical profile sources are not advertised as live endpoints.'
    },
    goExecution: {
      ...input.goExecution,
      note: 'Current GoTune settings, not a snapshot of the running process or a resolved launch configuration. Environment values are not included; inspect the relevant GoTune/Go settings when needed.'
    },
    startOptions: {
      currentMain: { command: 'gotune.runWithProfiler', note: 'Starts a Go main package with an overlay-injected pprof server; may prompt for a target.' },
      launch: { command: 'gotune.runLaunchWithProfiler', configurations: input.launchConfigurations,
        note: 'Go launch configurations scoped to their workspace folders. Read the selected effective launch configuration for args/env and variable substitution before reproducing it.' },
      test: { command: 'gotune.profileTest', file: input.activeEditor?.isTestFile ? input.activeEditor.file : undefined,
        note: 'Profiles a Go test selected in the editor. Inspect the test file for the exact test name; go test can also be run with host terminal tools.' },
      note: 'Command IDs are VS Code UI actions, not shell commands. Use host command execution if available, or the existing GoTune controls. Ordinary go run does not inject the GoTune pprof server.'
    },
    scenarios: input.scenarios.map(scenario => ({
      id: scenario.id,
      name: scenario.name,
      target: scenario.target,
      targetDirectory: scenario.targetDirectory,
      launchConfiguration: scenario.launchConfiguration,
      launchWorkspaceFolder: scenario.launchWorkspaceFolder,
      problem: scenario.problem,
      workloadKind: scenario.workloadKind,
      workload: scenario.workload,
      workloadTaskSource: scenario.workloadTaskSource,
      workloadTaskDefinition: scenario.workloadTaskDefinition,
      warmupSeconds: scenario.warmupSeconds,
      captureSeconds: scenario.captureSeconds,
      captureKinds: scenario.captureKinds,
      benchmarkCount: scenario.benchmarkCount,
      benchmarkTime: scenario.benchmarkTime,
      successMetrics: scenario.successMetrics,
      requiresUserReproduction: scenario.workloadKind === 'manual'
    })),
    sourcePathMappings: input.sourcePathMappings,
    workloadNote: 'Saved scenarios describe intended workloads; they are not necessarily running. If no scenario or known test reproduces the issue, ask how to reproduce it before collecting samples.'
  };
}
