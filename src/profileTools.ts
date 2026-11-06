import { compareProfiles } from './compare';
import { profileMeaning } from './insights';
import { CallNode, Hotspot, ProfileSession, SourceLocation } from './model';
import { applySourcePathMappings, sourcePathsMatch } from './sourcePath';

export interface ProfileToolState {
  sessions: readonly ProfileSession[];
  activeSessionId?: string;
  baselineSessionId?: string;
  hasRawProfile(id: string): boolean;
  sourcePathMappings: Record<string, string>;
}

export interface PageInput {
  offset?: number;
  limit?: number;
}

export interface QueryProfileInput extends PageInput {
  sessionId: string;
  functionId?: string;
  sortBy?: 'self' | 'cumulative';
}

export interface CompareProfilesInput extends PageInput {
  baselineSessionId: string;
  currentSessionId: string;
}

export class ProfileToolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

// Profile evidence DTOs omit historical endpoint URLs and raw artifacts.
// Live collection access is provided separately by the analysis-context tool.
export class ProfileTools {
  constructor(private readonly readState: () => ProfileToolState) {}

  list(input: PageInput = {}) {
    const state = this.readState();
    return {
      status: state.sessions.length ? 'ok' : 'no_profiles',
      activeSessionId: state.activeSessionId,
      baselineSessionId: state.baselineSessionId,
      profiles: page(state.sessions.map(session => metadata(session, state)), input),
      nextAction: state.sessions.length ? undefined
        : 'Use gotune_getAnalysisContext to find a live collection endpoint or an existing launch/test/scenario, then collect the missing evidence.'
    };
  }

  query(input: QueryProfileInput) {
    const state = this.readState();
    const session = requireProfile(state, input.sessionId);
    const sortBy = input.sortBy ?? 'cumulative';
    if (sortBy !== 'self' && sortBy !== 'cumulative') {
      throw new ProfileToolError('invalid_input', 'sortBy must be self or cumulative.');
    }
    const base = {
      status: session.total === 0 || session.hotspots.length === 0 ? 'no_samples' : 'ok',
      profile: metadata(session, state),
      meaning: profileMeaning(session.sampleType, session.source, session.captureMode),
      warnings: evidenceWarnings(session)
    };
    if (input.functionId === undefined) {
      const sorted = [...session.hotspots].sort((a, b) =>
        (sortBy === 'self' ? b.flat - a.flat : b.cumulative - a.cumulative)
        || a.id.localeCompare(b.id)
      );
      return {
        ...base,
        sortBy,
        hotspots: page(sorted.map(hotspot => hotspotSummary(hotspot, session, state)), input)
      };
    }

    const hotspot = session.hotspots.find(item => item.id === input.functionId);
    if (!hotspot) {
      throw new ProfileToolError('function_not_found', 'Function ID is not in this profile. Query its hotspots first.');
    }
    const paths = functionPaths(session.callTree, hotspot.id, state);
    const nameIsUnique = session.hotspots.filter(item => item.name === hotspot.name).length === 1;
    const lines = session.lineMetrics.filter(line => line.functionName === hotspot.name
      && (hotspot.location
        ? sourcePathsMatch(line.file, hotspot.location.file, state.sourcePathMappings)
        : nameIsUnique)
    ).sort((a, b) => b.value - a.value || a.line - b.line);
    return {
      ...base,
      function: hotspotSummary(hotspot, session, state),
      callPaths: paths,
      lines: page(lines.map(line => ({
        location: mappedLocation(line, state),
        self: line.flat,
        cumulative: line.value,
        cumulativePercent: percent(line.value, session.total)
      })), input),
      warnings: [
        ...base.warnings,
        'Call paths are sampled stack contexts, not request traces. Values can overlap; do not add cumulative costs.',
        ...(!hotspot.location && !nameIsUnique
          ? ['Source lines are ambiguous for this symbol; no line metrics are returned.'] : [])
      ]
    };
  }

  compare(input: CompareProfilesInput) {
    const state = this.readState();
    if (input.baselineSessionId === input.currentSessionId) {
      throw new ProfileToolError('invalid_input', 'Choose two different profile IDs.');
    }
    const baseline = requireProfile(state, input.baselineSessionId);
    const current = requireProfile(state, input.currentSessionId);
    let comparison;
    try {
      comparison = compareProfiles(baseline, current);
    } catch (error) {
      throw new ProfileToolError('incompatible_profiles', (error as Error).message);
    }
    return {
      status: 'ok',
      baseline: metadata(baseline, state),
      current: metadata(current, state),
      totalDelta: comparison.totalDelta,
      totalDeltaPercent: comparison.totalDeltaPercent,
      warnings: [...new Set([
        ...comparison.warnings,
        ...evidenceWarnings(baseline),
        ...evidenceWarnings(current),
        'These are raw sample differences, not proof of a speedup. Confirm the same workload, warmup and capture conditions.',
        ...(!baseline.scenarioId || !current.scenarioId
          ? ['Scenario identity is missing; matching workloads have not been established.'] : [])
      ])],
      entries: page(comparison.entries.map(entry => ({
        name: entry.name,
        before: entry.before,
        after: entry.after,
        delta: entry.delta,
        deltaPercent: entry.deltaPercent,
        location: mappedLocation(entry.location, state)
      })), input)
    };
  }
}

function requireProfile(state: ProfileToolState, id: string): ProfileSession {
  if (typeof id !== 'string' || !id) {
    throw new ProfileToolError('invalid_input', 'Provide a profile ID from gotune_listProfiles.');
  }
  const session = state.sessions.find(item => item.id === id);
  if (!session) {
    throw new ProfileToolError('profile_not_found', 'Profile no longer exists in this workspace. List profiles again.');
  }
  if (!state.hasRawProfile(id)) {
    throw new ProfileToolError('profile_unavailable', 'The raw profile is missing; its saved summary may be incomplete. Reimport or recapture it in GoTune.');
  }
  return session;
}

function metadata(session: ProfileSession, state: ProfileToolState) {
  return {
    id: session.id,
    name: session.name,
    importedAt: session.importedAt,
    target: session.target,
    sampleType: session.sampleType,
    sampleUnit: session.sampleUnit,
    total: session.total,
    captureDurationMs: session.captureDurationMs,
    captureMode: session.captureMode,
    processStartedAt: session.processStartedAt,
    scenarioId: session.scenarioId,
    available: state.hasRawProfile(session.id)
  };
}

function hotspotSummary(hotspot: Hotspot, session: ProfileSession, state: ProfileToolState) {
  return {
    functionId: hotspot.id,
    name: hotspot.name,
    self: hotspot.flat,
    cumulative: hotspot.cumulative,
    selfPercent: percent(hotspot.flat, session.total),
    cumulativePercent: percent(hotspot.cumulative, session.total),
    location: mappedLocation(hotspot.location, state)
  };
}

function mappedLocation(location: SourceLocation | undefined, state: ProfileToolState) {
  if (!location) return undefined;
  return {
    file: applySourcePathMappings(location.file, state.sourcePathMappings),
    line: location.line
  };
}

function evidenceWarnings(session: ProfileSession): string[] {
  const warnings = ['Source locations refer to the profiled build; verify they match the current checkout.'];
  if (session.total === 0 || session.hotspots.length === 0) {
    warnings.push('No effective samples were recorded. Reproduce the workload during a new capture; this does not prove the code has no cost.');
  }
  if (session.sampleType === 'cpu') {
    warnings.push('CPU samples measure CPU consumption, not wall-clock request latency.');
  }
  return warnings;
}

function page<T>(items: readonly T[], input: PageInput) {
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 20;
  if (!Number.isSafeInteger(offset) || offset < 0
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new ProfileToolError('invalid_input', 'offset must be a non-negative integer; limit must be between 1 and 50.');
  }
  const end = Math.min(offset + limit, items.length);
  return {
    items: items.slice(offset, end),
    total: items.length,
    offset,
    nextOffset: end < items.length ? end : undefined
  };
}

function percent(value: number, total: number): number {
  return total === 0 ? 0 : value / total * 100;
}

function functionPaths(roots: CallNode[], functionId: string, state: ProfileToolState) {
  type Frame = { functionId: string; name: string; location?: SourceLocation };
  const frame = (node: CallNode): Frame => ({
    functionId: node.id, name: node.name, location: mappedLocation(node.location, state)
  });
  const paths: Array<{
    value: number;
    ancestors: Frame[];
    omittedAncestorCount: number;
    callees: { items: Array<Frame & { value: number }>; total: number; truncated: boolean };
  }> = [];
  let total = 0;
  const ancestors: CallNode[] = [];
  const visit = (nodes: CallNode[]): void => {
    for (const node of nodes) {
      if (node.id === functionId) {
        total++;
        const children = [...node.children].sort((a, b) => b.value - a.value);
        paths.push({
          value: node.value,
          ancestors: ancestors.slice(-12).map(frame),
          omittedAncestorCount: Math.max(0, ancestors.length - 12),
          callees: {
            items: children.slice(0, 10).map(child => ({ ...frame(child), value: child.value })),
            total: children.length,
            truncated: children.length > 10
          }
        });
        paths.sort((a, b) => b.value - a.value);
        if (paths.length > 5) paths.pop();
      }
      ancestors.push(node);
      visit(node.children);
      ancestors.pop();
    }
  };
  visit(roots);
  return { items: paths, total, truncated: total > paths.length };
}
