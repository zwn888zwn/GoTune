'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { mainOffset, matchesPackage, packageConfig, scriptConfig, runForm, applyForm, mergeLaunch } = require('../out/runConfig');

test('main marker ignores strings, comments, methods and non-main packages', () => {
  const code = '// 🐈\npackage main\n/* func main() {} */\nconst example = `func main() {}`\nfunc main () {}';
  assert.equal(mainOffset(code), code.lastIndexOf('func main'));
  assert.equal(mainOffset('package tools\nfunc main() {}'), -1);
  assert.equal(mainOffset('package main\nfunc (s S) main() {}'), -1);
  assert.equal(mainOffset('package main\n// func main() {}'), -1);
});

test('uses the package directory and only reuses matching Go launch targets', () => {
  const cfg = scriptConfig('go', '/repo', '/repo/play/zwn/main.go');
  assert.equal(cfg.name, 'go run ./play/zwn');
  assert.equal(cfg.program, '${workspaceFolder}/play/zwn');
  assert.equal(matchesPackage(cfg, '/repo', '/repo/play/zwn'), true);
  assert.equal(matchesPackage(cfg, '/repo', '/other/play/zwn'), false);
  assert.equal(matchesPackage({ ...cfg, mode: 'test' }, '/repo', '/repo/play/zwn'), false);
  assert.throws(() => packageConfig('/repo', '/other'));
});

test('script targets stay bound to a file when the user switches editors', () => {
  for (const [language, type, file] of [['python', 'debugpy', 'a.py'], ['java', 'java', 'Demo.java'], ['javascript', 'node', 'a.js']]) {
    const cfg = scriptConfig(language, '/repo', '/repo/src/' + file);
    assert.equal(cfg.type, type);
    assert.equal(cfg.mainClass ?? cfg.program, '${workspaceFolder}/src/' + file);
    assert.deepEqual(applyForm(cfg, runForm(cfg)), cfg);
  }
  assert.equal(scriptConfig('plaintext', '/repo', '/repo/a.txt'), undefined);
});

test('editing arguments keeps spaces, equals signs and advanced options', () => {
  const base = { ...packageConfig('/repo', '/repo'), preLaunchTask: 'prepare', buildFlags: ['-tags=local'], envFile: '.env' };
  const updated = applyForm(base, { ...runForm(base), args: '--name\nwith spaces', env: 'A=a=b\nB=' });
  assert.deepEqual(updated.args, ['--name', 'with spaces']);
  assert.equal(updated.env.A, 'a=b');
  assert.equal(updated.env.B, '');
  assert.deepEqual(updated.buildFlags, base.buildFlags);
  assert.equal(updated.preLaunchTask, 'prepare');
  assert.equal(updated.envFile, '.env');
  assert.equal(base.args, undefined);
  assert.throws(() => applyForm(base, { ...runForm(base), env: 'A=x\nA=y' }));
});

test('module and main class forms preserve entry type and native argument format', () => {
  const config = { name: 'demo', request: 'launch', type: 'debugpy', module: 'pkg.demo' };
  assert.deepEqual(applyForm(config, { ...runForm(config), program: 'pkg.next' }), { ...config, module: 'pkg.next' });
  const java = { ...scriptConfig('java', '/root', '/root/Main.java'), args: '-p 12', projectName: 'demo' };
  const next = applyForm(java, { ...runForm(java), args: '-p 13', program: 'pkg.Foo' });
  assert.deepEqual(next, { ...java, args: '-p 13', mainClass: 'pkg.Foo' });
});

test('saving changes only the edited target and refuses stale edits and duplicate names', () => {
  const a = packageConfig('/repo', '/repo/a');
  const b = { name: 'attach', type: 'node', request: 'attach' };
  const edit = { ...a, name: 'renamed' };
  assert.deepEqual(mergeLaunch([a,b], a, edit), [edit,b]);
  assert.deepEqual(mergeLaunch([b], undefined, a), [b,a]);
  assert.throws(() => mergeLaunch([a,b], a, { ...edit, name: b.name }));
  assert.throws(() => mergeLaunch([{ ...a, args: ['changed'] }], a, edit));
  assert.throws(() => mergeLaunch([], a, edit));
});
