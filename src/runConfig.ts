import * as path from 'node:path';
import type { DebugConfiguration } from 'vscode';
import { isMainGoSource } from './goSource';

// Ignore comments and multiline string literals while preserving UTF-16 offsets.
export function mainOffset(source: string): number {
  if (!isMainGoSource(source)) return -1;
  const code = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|`[^`]*(?:`|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
    token => token.replace(/[^\r\n]/g, ' '));
  return code.search(/\bfunc\s+main\s*\(\s*\)\s*\{/);
}

export function packageConfig(root: string, directory: string): DebugConfiguration {
  const relative = path.relative(root, directory).split(path.sep).join('/');
  if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    throw new Error('启动目录不在所选工作区中');
  }
  return {
    type: 'go', request: 'launch', mode: 'debug',
    name: 'go run ' + (relative ? './' + relative : '.'),
    program: '${workspaceFolder}' + (relative ? '/' + relative : ''),
    cwd: '${workspaceFolder}'
  };
}

export function matchesPackage(configuration: DebugConfiguration, root: string, directory: string): boolean {
  const program = configuration.program;
  if (typeof program !== 'string' || !program || !['auto', 'debug'].includes(configuration.mode ?? 'auto')) return false;
  const resolved = program.replace(/\$\{workspaceFolder\}/g, () => root);
  return !resolved.includes('${') && path.resolve(root, resolved) === path.resolve(directory);
}

export interface RunForm {
  name: string;
  program: string;
  cwd: string;
  args: string;
  env: string;
  buildFlags: string;
}

export function scriptConfig(language: string, root: string, file: string): DebugConfiguration | undefined {
  if (language === 'go') return packageConfig(root, path.dirname(file));
  if (language === 'java') {
    const relative = path.relative(root, file).split(path.sep).join('/');
    return { name: 'Java · ' + path.basename(file), type: 'java', request: 'launch',
      mainClass: '${workspaceFolder}/' + relative, cwd: '${workspaceFolder}' };
  }
  const python = language === 'python';
  if (!python && language !== 'javascript') return undefined;
  const relative = path.relative(root, file).split(path.sep).join('/');
  const program = relative.startsWith('../') || path.isAbsolute(relative) ? file : '${workspaceFolder}/' + relative;
  return {
    name: (python ? 'python ' : 'node ') + relative,
    type: python ? 'debugpy' : 'node', request: 'launch', program,
    cwd: '${workspaceFolder}', console: 'integratedTerminal'
  };
}

export function entryField(config: DebugConfiguration): string {
  if (config.type === 'java') return 'mainClass';
  if (config.module && !config.program) return 'module';
  return 'program';
}

export function runForm(config: DebugConfiguration): RunForm {
  const { name, cwd, args, env, buildFlags } = config;
  const program = config[entryField(config)];
  if (typeof program !== 'string' || /[\r\n]/.test(program) || (cwd != null && typeof cwd !== 'string') ||
    (args != null && typeof args !== 'string' && (!Array.isArray(args) ||
      args.some(value => typeof value !== 'string' || /[\r\n]/.test(value)))) ||
    (env != null && (typeof env !== 'object' || Array.isArray(env) ||
      Object.entries(env).some(([key, value]) => /[=\r\n]/.test(key) || typeof value !== 'string' || /[\r\n]/.test(value))))) {
    throw new Error('这个配置包含特殊参数，请直接在 launch.json 编辑');
  }
  return {
    name, program, cwd: cwd ?? '', args: typeof args === 'string' ? args : args?.join('\n') ?? '',
    env: Object.entries(env ?? {}).map(([key, value]) => key + '=' + value).join('\n'),
    buildFlags: Array.isArray(buildFlags) ? buildFlags.join(' ') : buildFlags ?? ''
  };
}

// Patch only edited fields. Keep settings like envFile, preLaunchTask and dlvFlags intact.
export function applyForm(base: DebugConfiguration, form: RunForm): DebugConfiguration {
  const before = runForm(base);
  const result: DebugConfiguration = { ...base, name: form.name.trim(), [entryField(base)]: form.program.trim() };
  if (!result.name || !form.program.trim()) throw new Error('请填写配置名称和目标路径');
  for (const field of ['cwd', 'buildFlags'] as const) {
    if (form[field] === before[field]) continue;
    if (form[field].trim()) result[field] = form[field].trim();
    else delete result[field];
  }
  if (form.args !== before.args) {
    if (form.args) result.args = typeof base.args === 'string' ? form.args : form.args.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    else delete result.args;
  }
  if (form.env !== before.env) {
    const env: Record<string, string> = Object.create(null);
    for (const line of form.env.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const split = line.indexOf('=');
      const key = line.slice(0, split).trim();
      if (split < 1 || !key || /\s/.test(key) || key in env) throw new Error('环境变量请每行填写一个不重复的 KEY=value');
      env[key] = line.slice(split + 1);
    }
    if (Object.keys(env).length) result.env = env;
    else delete result.env;
  }
  return result;
}

export function mergeLaunch(entries: DebugConfiguration[], original: DebugConfiguration | undefined,
  updated: DebugConfiguration): DebugConfiguration[] {
  const index = original ? entries.findIndex(entry => entry.name === original.name) : -1;
  if (original && (index < 0 || JSON.stringify(entries[index]) !== JSON.stringify(original))) {
    throw new Error('配置已在其他地方修改，请重新打开后编辑');
  }
  if (entries.some((entry, i) => i !== index && entry.name === updated.name)) {
    throw new Error('已存在同名配置，请换一个名称');
  }
  const next = [...entries];
  next[index < 0 ? entries.length : index] = updated;
  return next;
}
