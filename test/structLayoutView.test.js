'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const vm = require('node:vm');

let state;
const vscode = {
  ViewColumn: { Beside: 2 },
  ProgressLocation: { Window: 10 },
  Uri: {
    from: (value) => value,
    file: (file) => ({ scheme: 'file', fsPath: file })
  },
  Range: class Range { constructor(...values) { this.values = values; } },
  WorkspaceEdit: class WorkspaceEdit {
    replace(uri, range, text) { this.replacement = { uri, range, text }; }
  },
  window: {
    createWebviewPanel: () => state.panel,
    withProgress: async (options, run) => run(),
    showErrorMessage: (message) => state.errors.push(message),
    showTextDocument: async (document) => { state.shown = document; }
  },
  workspace: {
    getWorkspaceFolder: () => state.inWorkspace ? {} : undefined,
    registerTextDocumentContentProvider: (scheme, provider) => {
      state.provider = provider;
      return { dispose: () => { state.disposed = true; } };
    },
    openTextDocument: async () => state.document,
    applyEdit: async (edit) => { state.edits.push(edit); return state.applySucceeds; }
  },
  commands: { executeCommand: async (...args) => { state.commands.push(args); } }
};
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
};
const { showStructLayoutPanel } = require('../out/structLayoutView');
Module._load = originalLoad;

function fixture(overrides = {}) {
  const source = 'package sample\ntype layout struct {\n ready bool\n count int64\n retry bool\n}\n';
  state = {
    inWorkspace: true, applySucceeds: true, edits: [], errors: [], commands: [], messages: [],
    document: {
      uri: vscode.Uri.file('/workspace/sample.go'), version: 1, lineCount: source.split('\n').length,
      getText: () => source, lineAt: (line) => ({ text: source.split('\n')[line] })
    },
    panel: {
      onDidDispose: (callback) => { state.close = callback; },
      webview: {
        onDidReceiveMessage: (callback) => { state.receive = callback; },
        postMessage: async (message) => { state.messages.push(message); }
      }
    }
  };
  const result = {
    name: 'layout', file: '/workspace/sample.go', line: 2, size: 24, optimizedSize: 16,
    fields: [], optimizedFields: [], safeToApply: true,
    optimizedSource: source.replace(' ready bool\n count int64', ' count int64\n ready bool'),
    ...overrides
  };
  const editing = { document: state.document, version: 1, source, recheck: async () => result };
  return { result, editing };
}

test('opens a read-only diff before applying and disposes the preview provider', async () => {
  const { result, editing } = fixture();
  showStructLayoutPanel(result, editing);
  await state.receive({ command: 'preview' });
  assert.equal(state.commands[0][0], 'vscode.diff');
  assert.equal(state.commands[0][1], editing.document.uri);
  assert.match(state.commands[0][2].scheme, /^gotune-layout-/);
  assert.equal(state.provider.provideTextDocumentContent(), result.optimizedSource);
  assert.equal(state.edits.length, 0);
  state.close();
  assert.equal(state.disposed, true);
});

test('rechecks safety and applies the candidate through an undoable editor edit', async () => {
  const { result, editing } = fixture();
  let checked = false;
  editing.recheck = async () => { checked = true; return result; };
  showStructLayoutPanel(result, editing);
  await state.receive({ command: 'apply' });
  assert.equal(checked, true);
  assert.equal(state.edits.length, 1);
  assert.equal(state.edits[0].replacement.text, result.optimizedSource);
  assert.equal(state.shown, editing.document);
  assert.deepEqual(state.messages, [{ command: 'applied' }, { command: 'ready' }]);
});

test('refuses stale source before preview and after the asynchronous safety check', async () => {
  const { result, editing } = fixture();
  showStructLayoutPanel(result, editing);
  state.document.version++;
  await state.receive({ command: 'preview' });
  assert.match(state.errors[0], /源码已变化/);
  assert.equal(state.commands.length, 0);
  state.document.version = 1;
  editing.recheck = async () => { state.document.version++; return result; };
  await state.receive({ command: 'apply' });
  assert.equal(state.edits.length, 0);
  assert.match(state.errors[1], /源码已变化/);
});

test('refuses apply when a package change makes the candidate unsafe or different', async () => {
  for (const change of [{ safeToApply: false }, { optimizedSource: 'different source' }]) {
    const { result, editing } = fixture();
    editing.recheck = async () => ({ ...result, ...change });
    showStructLayoutPanel(result, editing);
    await state.receive({ command: 'apply' });
    assert.equal(state.edits.length, 0);
    assert.match(state.errors[0], /包内代码或布局已变化/);
  }
});

test('unsafe, unchanged, third-party and outside-workspace layouts cannot be applied', async () => {
  for (const overrides of [
    { safeToApply: false }, { optimizedSize: 24 }, { file: '/go/pkg/mod/example/sample.go' }, { outside: true }
  ]) {
    const { result, editing } = fixture(overrides);
    if (overrides.outside) state.inWorkspace = false;
    showStructLayoutPanel(result, editing);
    await state.receive({ command: 'apply' });
    assert.equal(state.edits.length, 0);
  }
});

test('keeps the webview buttons disabled after apply and restores them after preview', () => {
  const { result, editing } = fixture();
  showStructLayoutPanel(result, editing);
  const buttons = ['preview', 'apply'].map(command => ({
    dataset: { command }, disabled: false,
    addEventListener: function (event, callback) { this.click = callback; }
  }));
  let messageHandler;
  vm.runInNewContext(state.panel.webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1], {
    acquireVsCodeApi: () => ({ postMessage: (message) => state.messages.push(message) }),
    document: { querySelectorAll: () => buttons },
    window: { addEventListener: (event, callback) => { messageHandler = callback; } }
  });
  buttons[0].click();
  assert.equal(buttons.every(button => button.disabled), true);
  messageHandler({ data: { command: 'ready' } });
  assert.equal(buttons.some(button => button.disabled), false);
  buttons[1].click();
  messageHandler({ data: { command: 'applied' } });
  messageHandler({ data: { command: 'ready' } });
  assert.equal(buttons.every(button => button.disabled), true);
});
