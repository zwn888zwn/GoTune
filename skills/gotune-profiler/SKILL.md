---
name: gotune-profiler
description: Investigate Go performance using GoTune's current target, pprof collection endpoints and recorded evidence. Use for GoTune profiling, CPU or memory hotspots, blocking analysis and before/after comparisons; reuse captures or collect missing data with host tools.
---

# GoTune profiler

Use GoTune's runtime context and recorded evidence together with the workspace
source. GoTune's AI tools are read-only. Use the host's terminal and file tools
when additional collection or source inspection is needed within the user's task.

## Find and inspect evidence

1. Call `gotune_getAnalysisContext` to identify the current target, live data
   endpoints, source mappings and saved reproduction scenarios. Its `captures`
   field includes profile IDs, the active profile, baseline, metric units,
   duration and raw-data availability. Use `gotune_listProfiles` for more pages.
   A historical profile may belong to a different target or process. Use the
   user's chosen capture, or the active one for "current profile". Keep that
   explicit ID for subsequent calls even if the editor selection changes.
2. Call `gotune_queryProfile` with `sessionId`. Compare `sortBy: "self"` with
   `sortBy: "cumulative"` to distinguish expensive code from expensive callers.
   Results are paginated; use `nextOffset` when more rows are relevant.
3. Pass a returned `functionId` to `gotune_queryProfile` for its source-line
   costs and sampled calling paths. Paths include the selected function's
   sampled value, ancestors, and immediate callees. Respect truncation markers;
   these are selected stack contexts, not a complete execution trace.
4. Read the indicated source with the host's normal code tools. Locations are
   one-based and use GoTune source-path mappings. Verify that the local code
   matches the profiled build before attributing cost to a particular statement.

## Collect missing evidence

Do not ask the user to record data merely because `captures` is empty. First
check the current context for available endpoints and a known workload.

- For a running managed target, GET the appropriate returned URL with host
  terminal/network tools and save the response to a local artifact. Quote the
  URL as a single shell argument, preserve its query parameters, check HTTP
  errors and allow enough time for a timed capture. Access tokens are temporary;
  do not include them in the final answer or project files. Refresh context
  after a restart or connection failure instead of reusing a historical URL.
- Use the terminal on the workspace extension host. On SSH/container workspaces,
  the returned localhost address is not the desktop's localhost.
- A CPU request records while it is running. Run the known workload concurrently,
  or have the user reproduce the operation during the capture. Do not await the
  capture and only then start the workload. Do not interrupt a manual recording
  or request another CPU capture when the context marks it unavailable.
- Use the configured Go executable with `go tool pprof -top`, `-list` and other
  pprof reports for newly downloaded protobufs. Text goroutine stacks and runtime
  traces are different formats; use text inspection or `go tool trace` as
  appropriate. Files collected through the terminal are not automatically added
  to GoTune's profile list; analyze them directly or import them with GoTune.
- If there is no managed endpoint, inspect the supplied launch/test references
  or the application's existing profiling setup. VS Code command IDs are not
  terminal commands. Use host command execution if supported; otherwise use the
  existing GoTune UI when its overlay startup is required. Plain `go run` does
  not automatically expose pprof. Do not invent an address or assume a historical
  endpoint is still live.
- Saved scenarios describe intended targets and workloads, not active processes.
  Reuse the matching workload, warmup and duration. Inspect referenced task/launch
  configurations as needed. If reproduction is unknown or manual, ask how to
  trigger the operation rather than inventing traffic or profiling an idle service.

Empty CPU samples often mean no workload ran during capture. Explain unavailable
evidence explicitly; do not replace it with a claimed measurement or silently
analyze a different capture. Enabling a disabled mutex/block sampler requires a
restart; only do so within the user's authorized scope. Discovering context
itself never restarts the target.

## Interpret the metrics

- Self cost excludes descendants; cumulative cost includes descendants. Costs
  on overlapping stacks must not be added together. A large caller alone does
  not establish that its own implementation is the bottleneck.
- CPU samples are CPU consumption, not request wall-clock latency. Wait-time
  profiles can aggregate delays across goroutines.
- `alloc_space` / `alloc_objects` show allocation pressure. `inuse_space` /
  `inuse_objects` attribute live objects to their allocation stacks, not the
  references keeping them alive. One heap snapshot cannot establish a leak.
- Mutex contention is attributed to unlock stacks; block profiles describe
  blocking stacks. Preserve the tool's metric explanation and warnings.
- A function absent from samples is not proven cost-free. Source inspection
  supports a hypothesis; it is not a substitute for runtime measurements.

## Compare and report

Use `gotune_compareProfiles` with explicit `baselineSessionId` and
`currentSessionId`. It rejects incompatible metrics, targets, durations and
cumulative allocation comparisons. Retain returned warnings: matching IDs or
durations alone do not prove equal workloads. Check workload, warmup and process
lifecycle before interpreting raw differences as an improvement. Do not claim
statistical significance from a single pair of captures.

Respond in the user's language. Cite the capture, metric/unit, measured self or
cumulative cost, and relevant source location. Separate observed cost from the
suspected cause, then suggest a focused next action and how to measure it under
the same conditions. Changes to source remain governed by the user's request.
