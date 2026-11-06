'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ProfileTools } = require('../out/profileTools');

function fixture(id = 'before', total = 100) {
  const leaf = { id: '2', name: 'main.work', location: { file: '/app/main.go', line: 20 } };
  const parent = { id: '1', name: 'main.run', location: { file: '/app/main.go', line: 10 } };
  return {
    id, name: id, source: 'http://localhost:1234/debug/pprof/profile?token=private-token',
    importedAt: 123, sampleType: 'cpu', sampleUnit: 'nanoseconds', total,
    target: 'example/app', captureDurationMs: 10000,
    hotspots: [
      { ...parent, flat: total * 0.1, cumulative: total },
      { ...leaf, flat: total * 0.9, cumulative: total * 0.9 }
    ],
    callTree: [{ ...parent, value: total, children: [
      { ...leaf, value: total * 0.9, children: [] }
    ] }],
    lineMetrics: [{ file: '/app/main.go', line: 20, functionName: 'main.work', value: total * 0.9, flat: total * 0.9 }]
  };
}

function setup(sessions = [fixture()]) {
  const state = {
    sessions, activeSessionId: sessions[0]?.id, baselineSessionId: sessions[0]?.id,
    hasRawProfile: () => true, sourcePathMappings: { '/app': '/workspace' }
  };
  return { state, tools: new ProfileTools(() => state) };
}

test('empty history and missing raw files are distinct from empty samples', () => {
  const { state, tools } = setup([]);
  assert.equal(tools.list().status, 'no_profiles');
  state.sessions.push({ ...fixture(), total: 0, hotspots: [], callTree: [], lineMetrics: [] });
  assert.equal(tools.query({ sessionId: 'before' }).status, 'no_samples');
  state.hasRawProfile = () => false;
  assert.equal(tools.list().profiles.items[0].available, false);
  assert.throws(() => tools.query({ sessionId: 'before' }), { code: 'profile_unavailable' });
  assert.throws(() => tools.query({ sessionId: 'deleted' }), { code: 'profile_not_found' });
});

test('query pins a capture even after the current profile changes and does not mutate UI state', () => {
  const { state, tools } = setup([fixture(), fixture('after', 40)]);
  const original = JSON.stringify(state.sessions);
  state.activeSessionId = 'after';
  const first = tools.query({ sessionId: 'before', sortBy: 'self', limit: 1 });
  assert.equal(first.profile.total, 100);
  assert.equal(first.hotspots.items[0].functionId, '2');
  assert.equal(first.hotspots.nextOffset, 1);
  const second = tools.query({ sessionId: 'before', sortBy: 'self', offset: 1, limit: 1 });
  assert.equal(second.hotspots.items[0].functionId, '1');
  assert.equal(second.hotspots.nextOffset, undefined);
  assert.equal(state.activeSessionId, 'after');
  assert.equal(state.baselineSessionId, 'before');
  assert.equal(JSON.stringify(state.sessions), original);
  assert.throws(() => tools.query({ sessionId: 'before', limit: 1000 }), { code: 'invalid_input' });
});

test('function paths use the selected stack cost, map paths and match IDs rather than similar names', () => {
  const { state, tools } = setup();
  state.sessions[0].callTree.push({
    id: '3', name: 'other.run', value: 500, children: [
      { id: '4', name: 'main.work', value: 500, children: [] }
    ]
  });
  const result = tools.query({ sessionId: 'before', functionId: '2' });
  assert.equal(result.callPaths.total, 1);
  assert.equal(result.callPaths.items[0].value, 90);
  assert.equal(result.callPaths.items[0].ancestors[0].functionId, '1');
  assert.equal(result.function.location.file, '/workspace/main.go');
  assert.deepEqual(result.lines.items[0], {
    location: { file: '/workspace/main.go', line: 20 }, self: 90, cumulative: 90, cumulativePercent: 90
  });
  assert.throws(() => tools.query({ sessionId: 'before', functionId: 'unknown' }), { code: 'function_not_found' });
});

test('calling contexts are bounded and truncation is explicit', () => {
  const { state, tools } = setup();
  state.sessions[0].callTree = Array.from({ length: 8 }, (_, index) => ({
    id: String(index + 10), name: `caller${index}`, value: index + 1, children: [
      { id: '2', name: 'main.work', value: index + 1, children: [] }
    ]
  }));
  const paths = tools.query({ sessionId: 'before', functionId: '2' }).callPaths;
  assert.equal(paths.total, 8);
  assert.equal(paths.truncated, true);
  assert.deepEqual(paths.items.map(item => item.value), [8, 7, 6, 5, 4]);
});

test('comparisons preserve metric checks, units, workload warnings and baseline selection', () => {
  const { state, tools } = setup([fixture(), fixture('after', 40)]);
  const input = { baselineSessionId: 'before', currentSessionId: 'after', limit: 1 };
  const result = tools.compare(input);
  assert.equal(result.totalDelta, -60);
  assert.equal(result.current.sampleUnit, 'nanoseconds');
  assert.equal(result.entries.total, 2);
  assert.equal(result.entries.items[0].location.file, '/workspace/main.go');
  assert.ok(result.warnings.some(warning => warning.includes('workload')));
  assert.equal(state.activeSessionId, 'before');
  assert.equal(state.baselineSessionId, 'before');
  state.sessions[1].captureDurationMs = 5000;
  assert.throws(() => tools.compare(input), { code: 'incompatible_profiles' });
  state.sessions[1].captureDurationMs = 10000;
  state.sessions[1].sampleType = 'alloc_space';
  assert.throws(() => tools.compare(input), { code: 'incompatible_profiles' });
  state.hasRawProfile = id => id !== 'after';
  assert.throws(() => tools.compare(input), { code: 'profile_unavailable' });
});

test('model responses never include raw endpoint credentials or whole profiles', () => {
  const { tools } = setup([fixture(), fixture('after', 40)]);
  const responses = [tools.list(), tools.query({ sessionId: 'before' }),
    tools.query({ sessionId: 'before', functionId: '2' }),
    tools.compare({ baselineSessionId: 'before', currentSessionId: 'after' })];
  for (const result of responses) {
    assert.doesNotMatch(JSON.stringify(result), /private-token|localhost|"callTree"|"source":/);
  }
});

test('a single heap snapshot is described as live allocations rather than retained references', () => {
  const { state, tools } = setup();
  state.sessions[0].sampleType = 'inuse_space';
  state.sessions[0].sampleUnit = 'bytes';
  const result = tools.query({ sessionId: 'before' });
  assert.equal(result.profile.sampleUnit, 'bytes');
  assert.match(result.meaning, /分配调用栈/);
});
