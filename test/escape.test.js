'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { fileURLToPath, pathToFileURL } = require('node:url');

let state;
class Position { constructor(line, character) { this.line = line; this.character = character; } }
class Range {
  constructor(startLine, startColumn, endLine, endColumn) {
    this.start = new Position(startLine, startColumn);
    this.end = new Position(endLine, endColumn);
  }
  contains(position) { return position.line >= this.start.line && position.line <= this.end.line; }
}
const uri = (file) => ({ scheme: 'file', fsPath: file, toString: () => pathToFileURL(file).href });
const vscode = {
  Position, Range, Uri: { file: uri, parse: (value) => uri(fileURLToPath(value)) },
  ProgressLocation: { Window: 10 }, SymbolKind: { Function: 11, Method: 5 },
  DiagnosticSeverity: { Information: 2 },
  Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
  Location: class { constructor(uri, range) { Object.assign(this, { uri, range }); } },
  DiagnosticRelatedInformation: class { constructor(location, message) { Object.assign(this, { location, message }); } },
  window: {
    get activeTextEditor() { return { document: state.document, selection: { active: new Position(3, 0) } }; },
    withProgress: async (options, run) => run(),
    showErrorMessage: (message) => state.errors.push(message),
    showInformationMessage: (message) => state.messages.push(message),
    showWarningMessage: (message) => state.errors.push(message),
    setStatusBarMessage: (message) => state.messages.push(message)
  },
  workspace: {
    fs: { stat: (value) => fs.stat(value.fsPath) },
    getConfiguration: (section) => ({ get: (key, fallback) => key === 'buildTags' ? 'integration' : fallback }),
    openTextDocument: async (value) => {
      if (value.fsPath === state.document.uri.fsPath) return state.document;
      const source = await fs.readFile(value.fsPath, 'utf8');
      return { lineCount: source.split('\n').length, lineAt: (line) => ({ text: source.split('\n')[line] }) };
    }
  },
  commands: { executeCommand: async () => [{ kind: 11, range: new Range(2, 0, 5, 1), children: [] }] }
};
const execFile = (executable, args, options, callback) => {
  state.calls.push({ executable, args, options });
  state.compile(args).then(result => callback(null, result), failure => callback(failure));
};
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === 'vscode') return vscode;
  if (name === 'node:child_process') return { execFile };
  return originalLoad.call(this, name, ...args);
};
const { analyzeEscapes } = require('../out/escape');
Module._load = originalLoad;

async function fixture(t, name = 'sample.go') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gotune-escape-fixture-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, name);
  const source = 'package sample\n\nfunc pointer() *int {\n 数 := 1; value := 数\n return &value\n}\n';
  await fs.writeFile(file, source);
  state = {
    calls: [], errors: [], messages: [], entries: [],
    document: {
      uri: uri(file), version: 1, isDirty: false, lineCount: source.split('\n').length,
      lineAt: (line) => ({ text: source.split('\n')[line] }),
      save: async () => { state.document.isDirty = false; return true; }
    },
    collection: { clear: () => { state.entries = []; }, set: (file, diagnostics) => state.entries.push({ file, diagnostics }) }
  };
  state.compile = async () => ({ stdout: '', stderr: '' });
  return { directory, file };
}

async function writeLog(args, file, records) {
  const flag = args.find(arg => arg.startsWith('-gcflags='));
  const directory = fileURLToPath(flag.split('-json=0,')[1]);
  await fs.mkdir(path.join(directory, 'sample'));
  await fs.writeFile(path.join(directory, 'sample', 'sample.json'),
    [JSON.stringify({ file }), ...records.map(record => typeof record === 'string' ? record : JSON.stringify(record))].join('\n'));
  return directory;
}

const analyze = () => analyzeEscapes(undefined, undefined, state.collection, '/configured/go', { GOROOT: '/configured' }, ['-race']);

test('saves the selected source before compiling and links escape reasons to source positions', async (t) => {
  const { file, directory } = await fixture(t);
  const other = path.join(directory, 'other.go');
  await fs.writeFile(other, 'package sample\nfunc other() {}\n');
  state.document.isDirty = true;
  let logDirectory;
  state.compile = async (args) => {
    assert.equal(state.document.isDirty, false);
    logDirectory = await writeLog(args, file, [{
      code: 'escape', message: 'value escapes to heap', range: { start: { line: 4, character: 12 } },
      relatedInformation: [
        { location: { uri: pathToFileURL(file).href, range: { start: { line: 5, character: 9 } } }, message: 'escflow: from &value' },
        { location: { uri: pathToFileURL(other).href, range: { start: { line: 2, character: 1 } } }, message: 'inlineLoc' }
      ]
    }, { code: 'escape', message: 'outside selected function', range: { start: { line: 8, character: 1 } } }]);
    return { stdout: '', stderr: '' };
  };
  await analyze();
  const [diagnostic] = state.entries[0].diagnostics;
  assert.equal(state.entries[0].diagnostics.length, 1);
  assert.deepEqual(diagnostic.range.start, new Position(3, 9)); // Go byte columns -> UTF-16, with 数 before value.
  assert.equal(diagnostic.relatedInformation[0].message, 'from &value');
  assert.deepEqual(diagnostic.relatedInformation[0].location.range, new Position(4, 8));
  assert.equal(diagnostic.relatedInformation[1].location.uri.fsPath, other);
  assert.equal(diagnostic.relatedInformation[1].message, '内联调用位置');
  assert.ok(state.calls[0].args.includes('-tags=integration'));
  assert.equal(state.calls[0].options.env.GOROOT, '/configured');
  await assert.rejects(fs.stat(logDirectory), { code: 'ENOENT' });
});

test('does not compile after a failed save', async (t) => {
  await fixture(t);
  state.document.isDirty = true;
  state.document.save = async () => false;
  await analyze();
  assert.equal(state.calls.length, 0);
  assert.match(state.errors[0], /保存源码/);
});

test('compiles test files without running tests', async (t) => {
  await fixture(t, 'sample_test.go');
  await analyze();
  assert.deepEqual(state.calls[0].args.slice(0, 2), ['test', '-c']);
});

test('falls back to compiler text when structured logging is unavailable', async (t) => {
  const { file } = await fixture(t);
  state.compile = async args => {
    await writeLog(args, file, ['invalid json']);
    return { stdout: '', stderr: `${file}:4:2: moved to heap: value` };
  };
  await analyze();
  assert.equal(state.entries[0].diagnostics[0].message, 'moved to heap: value');
  assert.equal(state.errors.length, 0);
});

test('discards results when the source changes during compilation', async (t) => {
  const { file } = await fixture(t);
  state.compile = async () => {
    state.document.version++;
    return { stdout: '', stderr: `${file}:4:2: moved to heap: value` };
  };
  await analyze();
  assert.equal(state.entries.length, 0);
  assert.match(state.messages[0], /源码已变化/);
});
