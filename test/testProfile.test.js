'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { profileGoTest } = require('../out/testProfile');

async function fixture(t, mode = 'pass') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gotune-test-fixture-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, 'fake-go');
  await fs.writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync('invocation.json', JSON.stringify({ args, cwd: process.cwd(), marker: process.env.GOTUNE_TEST_MARKER, pid: process.pid }));
const cpu = args.find(arg => arg.startsWith('-cpuprofile=')).slice('-cpuprofile='.length);
const memory = args.find(arg => arg.startsWith('-memprofile=')).slice('-memprofile='.length);
fs.writeFileSync(cpu, 'cpu bytes');
fs.writeFileSync(memory, 'memory bytes');
fs.writeFileSync(args[args.indexOf('-o') + 1], 'test binary');
if (process.env.GOTUNE_TEST_MODE !== 'missing') {
  console.log(JSON.stringify({ Action: 'run', Test: 'TestWork' }));
}
console.log(JSON.stringify({ Action: 'output', Output: 'test output\\n' }));
if (process.env.GOTUNE_TEST_MODE === 'fail') {
  console.error('failure detail');
  process.exitCode = 1;
}
if (process.env.GOTUNE_TEST_MODE === 'wait') {
  const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync('child.pid', String(child.pid));
  setInterval(() => {}, 1000);
}
`, { mode: 0o700 });
  return {
    directory, goExecutable: executable, testName: 'TestWork', buildFlags: ['-tags=integration'],
    environment: { GOTUNE_TEST_MODE: mode, GOTUNE_TEST_MARKER: 'configured' }
  };
}

test('profiles only the selected test without caching or leaving a binary in the package', async (t) => {
  const options = await fixture(t);
  const result = await profileGoTest(options);
  assert.equal(result.error, undefined);
  assert.equal(result.output, 'test output\n');
  assert.equal(result.cpuProfile.toString(), 'cpu bytes');
  assert.equal(result.memoryProfile.toString(), 'memory bytes');
  const invocation = JSON.parse(await fs.readFile(path.join(options.directory, 'invocation.json'), 'utf8'));
  assert.equal(invocation.cwd, await fs.realpath(options.directory));
  assert.equal(invocation.marker, 'configured');
  assert.deepEqual(invocation.args.slice(0, 6), ['test', '-tags=integration', '.', '-json', '-count=1', '-run=^TestWork$']);
  const binary = invocation.args[invocation.args.indexOf('-o') + 1];
  await assert.rejects(fs.stat(path.dirname(binary)), { code: 'ENOENT' });
  assert.deepEqual((await fs.readdir(options.directory)).sort(), ['fake-go', 'invocation.json']);
});

test('keeps the profiles and readable output when the selected test fails', async (t) => {
  const result = await profileGoTest(await fixture(t, 'fail'));
  assert.equal(result.error, '测试失败');
  assert.equal(result.cpuProfile.toString(), 'cpu bytes');
  assert.equal(result.memoryProfile.toString(), 'memory bytes');
  assert.match(result.output, /test output\nfailure detail/);
});

test('does not attribute package initialization profiles to a test that never ran', async (t) => {
  const result = await profileGoTest(await fixture(t, 'missing'));
  assert.match(result.error, /没有运行到测试 TestWork/);
  assert.equal(result.cpuProfile, undefined);
  assert.equal(result.memoryProfile, undefined);
});

test('reports a missing Go executable without producing profiles', async (t) => {
  const options = await fixture(t);
  options.goExecutable = path.join(options.directory, 'missing-go');
  const result = await profileGoTest(options);
  assert.equal(result.error, '找不到 Go 工具');
  assert.equal(result.cpuProfile, undefined);
});

test('does not start an already-cancelled test', async (t) => {
  const options = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  const result = await profileGoTest({ ...options, signal: controller.signal });
  assert.equal(result.cancelled, true);
  assert.equal(result.error, undefined);
  await assert.rejects(fs.stat(path.join(options.directory, 'invocation.json')), { code: 'ENOENT' });
});

test('cancels the test process tree, cleans profiles and allows a subsequent run', { skip: process.platform === 'win32' }, async (t) => {
  const options = await fixture(t, 'wait');
  const controller = new AbortController();
  const pending = profileGoTest({ ...options, signal: controller.signal });
  t.after(() => controller.abort());
  let childPid;
  for (let attempt = 0; attempt < 150; attempt++) {
    try { childPid = Number(await fs.readFile(path.join(options.directory, 'child.pid'), 'utf8')); break; }
    catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(childPid, 'the simulated test binary did not start');
  const invocation = JSON.parse(await fs.readFile(path.join(options.directory, 'invocation.json'), 'utf8'));
  const profileDirectory = path.dirname(invocation.args.find(arg => arg.startsWith('-cpuprofile=')).slice('-cpuprofile='.length));
  controller.abort();
  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.equal(result.error, undefined);
  assert.equal(result.output, 'test output\n');
  assert.equal(result.cpuProfile, undefined);
  assert.equal(result.memoryProfile, undefined);
  await assert.rejects(fs.stat(profileDirectory), { code: 'ENOENT' });
  for (let attempt = 0; attempt < 150; attempt++) {
    try { process.kill(childPid, 0); }
    catch (failure) { if (failure.code === 'ESRCH') { childPid = undefined; break; } throw failure; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(childPid, undefined, 'the test binary survived cancellation');
  options.environment.GOTUNE_TEST_MODE = 'pass';
  const next = await profileGoTest(options);
  assert.equal(next.error, undefined);
  assert.equal(next.cpuProfile.toString(), 'cpu bytes');
});
