'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const manifest = require('../package.json');
const registered = new Map();
class CancellationError extends Error {}
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return {
    lm: { registerTool(name, tool) {
      registered.set(name, tool);
      return { dispose() { registered.delete(name); } };
    } },
    CancellationError,
    LanguageModelToolResult: class { constructor(content) { this.content = content; } },
    LanguageModelTextPart: class { constructor(value) { this.value = value; } }
  };
  return originalLoad.call(this, request, parent, isMain);
};
let registerProfileTools;
try {
  ({ registerProfileTools } = require('../out/languageModelTools'));
} finally {
  Module._load = originalLoad;
}

test('contributed tools execute structured reads, preserve errors, honor cancellation and dispose', async () => {
  const context = { subscriptions: [] };
  let reads = 0;
  registerProfileTools(context, () => {
    reads++;
    return { sessions: [], hasRawProfile: () => false, sourcePathMappings: {} };
  }, () => ({
    runtime: { status: 'idle' }, testProfiling: false, workspaceFolders: [],
    goExecution: { goExecutable: 'go', buildFlags: [], programArguments: [], environmentKeys: [] },
    launchConfigurations: [], scenarios: [], sourcePathMappings: {}, defaultCaptureSeconds: 10
  }));
  try {
    assert.deepEqual([...registered.keys()].sort(), manifest.contributes.languageModelTools.map(tool => tool.name).sort());
    const invoke = async (name, input) => {
      const result = await registered.get(name).invoke({ input }, { isCancellationRequested: false });
      return JSON.parse(result.content[0].value);
    };
    assert.equal((await invoke('gotune_listProfiles', {})).status, 'no_profiles');
    const analysis = await invoke('gotune_getAnalysisContext', {});
    assert.equal(analysis.target.status, 'idle');
    assert.equal(analysis.collection.status, 'no_managed_endpoint');
    assert.equal(analysis.captures.status, 'no_profiles');
    assert.equal((await invoke('gotune_queryProfile', { sessionId: 'gone' })).code, 'profile_not_found');
    const before = reads;
    registered.get('gotune_listProfiles').prepareInvocation({ input: {} });
    assert.equal(reads, before);
    assert.throws(() => registered.get('gotune_listProfiles').invoke({ input: {} }, {
      isCancellationRequested: true
    }), CancellationError);
    assert.equal(reads, before);
  } finally {
    context.subscriptions.forEach(subscription => subscription.dispose());
  }
  assert.equal(registered.size, 0);
});

test('the packaged skill points to a self-contained file and only registered GoTune tools', () => {
  for (const contribution of manifest.contributes.chatSkills) {
    const filename = path.resolve(__dirname, '..', contribution.path);
    const text = fs.readFileSync(filename, 'utf8');
    assert.equal(/^name: (.+)$/m.exec(text)[1], path.basename(path.dirname(filename)));
    const tools = new Set(manifest.contributes.languageModelTools.map(tool => tool.name));
    for (const [, tool] of text.matchAll(/`(gotune_\w+)`/g)) assert.ok(tools.has(tool), tool);
  }
});
