'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('view registrations and focus commands reference contributed views', () => {
  const manifest = require('../package.json');
  const declared = new Set(Object.values(manifest.contributes.views).flat().map(view => view.id));
  const source = ['extension', 'run'].map(name =>
    fs.readFileSync(path.join(__dirname, '../src', name + '.ts'), 'utf8')).join('\n');
  const registered = new Set([...source.matchAll(/register(?:TreeDataProvider|WebviewViewProvider)\(\s*'([^']+)'/g)]
    .map(match => match[1]));
  assert.deepEqual(registered, declared);
  for (const match of source.matchAll(/executeCommand\('([^']+)\.focus'/g)) {
    if (match[1].startsWith('gotune.')) assert.ok(declared.has(match[1]), `missing view: ${match[1]}`);
  }
});
