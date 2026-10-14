import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { shouldCreateProcessGroup, signalProcessTree } from './processTree';

export async function profileGoTest(options: {
  goExecutable: string;
  directory: string;
  testName: string;
  environment: Record<string, string>;
  buildFlags: string[];
  signal?: AbortSignal;
}): Promise<{ output: string; error?: string; cancelled?: boolean; cpuProfile?: Buffer; memoryProfile?: Buffer }> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gotune-test-'));
  const cpu = path.join(directory, 'cpu.pprof');
  const memory = path.join(directory, 'memory.pprof');
  let stdout = '', stderr = '', error: string | undefined;
  let cancelled = false;
  try {
    if (options.signal?.aborted) return { output: '', cancelled: true };
    await new Promise<void>((resolve) => {
      const child = spawn(options.goExecutable, [
        'test', ...options.buildFlags, '.', '-json', '-count=1',
        `-run=^${options.testName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
        '-timeout=5m', `-cpuprofile=${cpu}`, `-memprofile=${memory}`,
        '-o', path.join(directory, 'test.bin')
      ], {
        cwd: options.directory,
        env: { ...process.env, ...options.environment },
        detached: shouldCreateProcessGroup(),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      const stop = () => {
        if (process.platform === 'win32' && child.pid) {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (failure) => {
            if (failure) child.kill('SIGKILL');
          });
        } else {
          signalProcessTree(child, 'SIGKILL');
        }
      };
      const cancel = () => { cancelled = true; stop(); };
      const timeout = setTimeout(() => { error = '测试运行超时'; stop(); }, 10 * 60 * 1000);
      let stdoutBytes = 0, stderrBytes = 0;
      const append = (chunk: string, isError: boolean) => {
        const bytes = Buffer.byteLength(chunk);
        const outputBytes = isError ? (stderrBytes += bytes) : (stdoutBytes += bytes);
        if (outputBytes > 32 * 1024 * 1024) {
          if (!error) { error = '测试输出过多'; stop(); }
          return;
        }
        if (isError) stderr += chunk;
        else stdout += chunk;
      };
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => append(chunk, false));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => append(chunk, true));
      child.once('error', (failure: NodeJS.ErrnoException) => {
        error = failure.code === 'ENOENT' ? '找不到 Go 工具' : '测试失败';
        stderr += `${failure.message}\n`;
      });
      child.once('close', (code) => {
        clearTimeout(timeout);
        options.signal?.removeEventListener('abort', cancel);
        if (code !== 0 && !cancelled && !error) error = '测试失败';
        resolve();
      });
      options.signal?.addEventListener('abort', cancel, { once: true });
      if (options.signal?.aborted) cancel();
    });
    cancelled ||= Boolean(options.signal?.aborted);
    let ranTest = false;
    const output: string[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        if (event.Action === 'run' && event.Test === options.testName) ranTest = true;
        if (typeof event.Output === 'string') output.push(event.Output);
      } catch {
        output.push(`${line}\n`);
      }
    }
    if (cancelled) return { output: output.join('') + stderr, cancelled: true };
    if (!ranTest && !error) error = `没有运行到测试 ${options.testName}`;
    const readProfile = async (filename: string): Promise<Buffer | undefined> => {
      if (!ranTest) return undefined;
      try {
        return await fs.readFile(filename);
      } catch (failure) {
        if ((failure as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw failure;
      }
    };
    return {
      output: output.join('') + stderr,
      error,
      cpuProfile: await readProfile(cpu),
      memoryProfile: await readProfile(memory)
    };
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
