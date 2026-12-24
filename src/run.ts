import * as path from 'node:path';
import * as vscode from 'vscode';
import { discoverMainPackages } from './runner';
import { mainOffset, matchesPackage, packageConfig, scriptConfig } from './runConfig';
import { showRunEditor } from './runEditor';

type Folder = vscode.WorkspaceFolder;
type Config = vscode.DebugConfiguration;
export interface Target {
  folder?: Folder;
  config: Config;
  source: 'file' | 'launch' | 'compound' | 'workspace';
}

const selectionKey = 'gotune.selectedLauncher';
const current = 'current';
function key(target: Target): string {
  const { source, folder, config } = target;
  return JSON.stringify([source, folder?.uri.toString(), config.name, config.type, source === 'file' ? config.program ?? config.mainClass : null]);
}

function configuredTargets(): Target[] {
  const result: Target[] = [];
  const workspace = !!vscode.workspace.workspaceFile;
  function add(folder?: Folder) {
    const launch = vscode.workspace.getConfiguration('launch', folder?.uri);
    for (const field of ['configurations', 'compounds']) {
      const inspect = launch.inspect<Config[]>(field);
      const items = workspace && folder ? inspect?.workspaceFolderValue : inspect?.workspaceValue;
      if (!Array.isArray(items)) continue;
      for (const config of items) {
        if (typeof config?.name !== 'string' || !config.name || config.presentation?.hidden) continue;
        if (field === 'compounds') {
          result.push({ folder, config: { ...config, type: 'compound', request: 'launch' }, source: 'compound' });
        } else {
          result.push({ folder, config, source: folder ? 'launch' : 'workspace' });
        }
      }
    }
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) add(folder);
  if (workspace) add();
  return result;
}

function editorTarget(doc?: vscode.TextDocument): Target | undefined {
  if (!doc || doc.uri.scheme !== 'file') return;
  const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
  if (doc.languageId === 'go' && (doc.fileName.endsWith('_test.go') || mainOffset(doc.getText()) < 0)) return;
  const root = folder?.uri.fsPath ?? path.dirname(doc.fileName);
  const config = scriptConfig(doc.languageId, root, doc.fileName);
  if (!config) return;
  if (!folder) {
    for (const field of ['cwd', 'program', 'mainClass']) {
      if (config[field]) config[field] = config[field].replace('${workspaceFolder}', () => root);
    }
  }
  return { folder, config, source: 'file' };
}

async function pythonModule(target: Target): Promise<Config> {
  const { folder, config } = target;
  if (!folder || config.type !== 'debugpy' || target.source !== 'file' || !config.program) return config;
  const file = config.program.replace('${workspaceFolder}', () => folder.uri.fsPath);
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  if (!/^\s*from\s+\.+[\w.]*\s+import\b/m.test(document.getText())) return config;
  const parts = [path.basename(file, path.extname(file))];
  let dir = path.dirname(file);
  while (dir !== folder.uri.fsPath && path.dirname(dir) !== dir) {
    try { await vscode.workspace.fs.stat(vscode.Uri.file(path.join(dir, '__init__.py'))); }
    catch { break; }
    parts.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  if (parts.length < 2) return config;
  if (['__main__', '__init__'].includes(parts.at(-1)!)) parts.pop();
  const { program, ...rest } = config;
  const relative = path.relative(folder.uri.fsPath, dir).split(path.sep).join('/');
  return { ...rest, module: parts.join('.'), cwd: relative ? '${workspaceFolder}/' + relative : '${workspaceFolder}' };
}

class Row extends vscode.TreeItem {
  constructor(label: string, icon: string, command: string, readonly target?: Target) {
    super(label);
    this.iconPath = new vscode.ThemeIcon(icon);
    this.command = { title: label, command, arguments: command === 'gotune.pinTarget' ? [target ? key(target) : current] : [] };
    if (target) {
      this.contextValue = target.config.request === 'attach' ? 'attach' : 'launch';
      this.description = [target.folder?.name, target.config.type].filter(Boolean).join(' · ');
      this.tooltip = [label, target.folder?.uri.fsPath, target.config.program ?? target.config.mainClass].filter(Boolean).join('\n');
    }
  }
}

export function registerRun(context: vscode.ExtensionContext, output: vscode.OutputChannel,
  resolveGo: (uri: vscode.Uri) => { goExecutable: string; environment: Record<string, string> }): void {
  const changes = new vscode.EventEmitter<void>();
  let launches = configuredTargets();
  let discovered: Target[] = [];
  let active = editorTarget(vscode.window.activeTextEditor?.document);
  function updateEditor() {
    active = editorTarget(vscode.window.activeTextEditor?.document);
    refresh();
  }
  let selected = context.workspaceState.get<string>(selectionKey, current);
  // Only persist auto-generated file paths and a launch name. Never persist launch environments.
  const saved = context.workspaceState.get<{ folder?: string; config: Config }>('gotune.lastFileTarget');
  const restoredFolder = vscode.workspace.workspaceFolders?.find(f => f.uri.toString() === saved?.folder);
  if (saved && (restoredFolder || !saved.folder)) discovered.push({ folder: restoredFolder, config: saved.config, source: 'file' });

  const status = (id: string, command: string, title: string, text: string, priority: number) => {
    const item = vscode.window.createStatusBarItem('gotune.' + id, vscode.StatusBarAlignment.Left, priority);
    item.command = 'gotune.' + command;
    item.name = 'GoTune · ' + title;
    item.tooltip = title;
    item.text = text;
    context.subscriptions.push(item);
    return item;
  };
  const picker = status('launcher', 'selectRun', '选择启动目标', '', 94);
  const play = status('play', 'run', '运行所选目标', '$(play)', 93);
  const debug = status('debug', 'debug', '调试所选目标', '$(debug-alt)', 92);
  const stop = status('stop', 'stopRun', '停止当前调试会话', '$(debug-stop)', 91);
  const tools = status('edit', 'editRun', '编辑运行配置', '$(settings-gear)', 90);

  function targets(): Target[] {
    const all = [...launches, ...discovered];
    if (active) all.push(active);
    return [...new Map(all.map(t => [key(t), t])).values()];
  }

  function chosen(): Target | undefined {
    return selected === current ? editorTarget(vscode.window.activeTextEditor?.document) : targets().find(t => key(t) === selected);
  }

  function refresh() {
    const target = selected === current ? active : chosen();
    const visible = !!active || !!target || launches.length > 0;
    const label = selected === current ? (active ? '当前文件 · ' + active.config.name : '选择启动目标')
      : target?.config.name ?? '重新选择目标';
    picker.text = '$(list-selection) ' + label.replaceAll('$(', '＄(').slice(0, 38) + ' $(chevron-down)';
    picker.tooltip = [label, target?.folder?.uri.fsPath, '点击切换启动目标'].filter(Boolean).join('\n');
    for (const item of [picker, play, debug, tools]) {
      if (visible && !(item === play && target?.config.request === 'attach')) item.show();
      else item.hide();
    }
    const session = vscode.debug.activeDebugSession;
    if (session && visible) {
      stop.tooltip = '停止当前会话 · ' + session.name;
      stop.show();
    } else stop.hide();
    changes.fire();
  }

  async function pin(target?: Target) {
    selected = target ? key(target) : current;
    if (target?.source === 'file') {
      discovered = [target, ...discovered.filter(t => key(t) !== selected)];
      await context.workspaceState.update('gotune.lastFileTarget', {
        folder: target.folder?.uri.toString(), config: target.config
      });
    }
    await context.workspaceState.update(selectionKey, selected);
    refresh();
  }

  async function findMain() {
    if (!vscode.workspace.isTrusted) throw new Error('请先信任工作区');
    const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: '查找 Go 入口…' }, async () => {
      const result: Target[] = [];
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        if (folder.uri.scheme !== 'file') continue;
        const { goExecutable, environment } = resolveGo(folder.uri);
        const packages = await discoverMainPackages(goExecutable, [folder.uri.fsPath], environment, output);
        for (const pkg of packages) {
          result.push({ folder, source: 'file', config: packageConfig(folder.uri.fsPath, pkg.directory) });
        }
      }
      return result;
    });
    if (!found.length) throw new Error('没有发现 Go main 包。可直接打开入口文件，或查看 GoTune Target 输出。');
    discovered = [...discovered.filter(t => t.config.type !== 'go' || key(t) === selected), ...found];
    refresh();
    const choice = await vscode.window.showQuickPick(found.map(t => ({
      label: t.config.name, description: t.folder?.name, target: t
    })), { title: '选择 Go 入口' });
    if (choice) await pin(choice.target);
  }

  async function pick() {
    const items: (vscode.QuickPickItem & { target?: Target; action?: string })[] = [
      { label: '$(file-code) 当前文件', description: active?.config.name ?? '切换到可运行文件时自动跟随' },
      ...targets().map(t => ({ label: t.config.name, description: [t.folder?.name, t.config.type].join(' · '), target: t })),
      { label: '$(search) 查找 Go main 包…', action: 'gotune.findMain' },
      { label: '$(debug-alt) VS Code 选择并启动调试…', action: 'workbench.action.debug.selectandstart' },
      { label: '$(gear) 编辑原生调试配置…', action: 'workbench.action.debug.configure' }
    ];
    const item = await vscode.window.showQuickPick(items, { title: '选择启动目标', matchOnDescription: true });
    if (!item) return;
    if (item.action) await vscode.commands.executeCommand(item.action);
    else await pin(item.target);
  }

  async function start(target: Target | undefined, debugging: boolean, draft?: Config) {
    if (!vscode.workspace.isTrusted) throw new Error('请先信任工作区');
    if (!target) return pick();
    const { folder, source, config } = target;
    if (folder && !vscode.workspace.workspaceFolders?.some(f => f.uri.toString() === folder.uri.toString())) {
      throw new Error('目标工作区已关闭，请重新选择');
    }
    if (source === 'compound' && !folder) {
      await vscode.commands.executeCommand('workbench.action.debug.selectandstart');
      return;
    }
    const byName = !draft && (source === 'launch' || source === 'compound');
    if (byName && !configuredTargets().some(t => key(t) === key(target))) throw new Error('目标已变更，请重新选择');
    const launch = draft ?? (byName ? config.name : await pythonModule(target));
    await vscode.debug.startDebugging(folder, launch, { noDebug: !debugging && config.request !== 'attach' });
  }

  function targetForFile(uri: vscode.Uri) {
    const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
    const target = editorTarget(doc);
    if (!target) throw new Error('当前文件没有可用的运行入口');
    if (!target.folder || doc?.languageId !== 'go') return target;
    const matches = launches.filter(t => t.folder === target.folder && t.config.type === 'go' &&
      t.config.request === 'launch' && matchesPackage(t.config, t.folder!.uri.fsPath, path.dirname(uri.fsPath)));
    return matches.length === 1 ? matches[0] : target;
  }

  function register(id: string, fn: (arg?: unknown) => Promise<unknown>) {
    context.subscriptions.push(vscode.commands.registerCommand('gotune.' + id, async arg => {
      try { await fn(arg); } catch (error) {
        void vscode.window.showErrorMessage('GoTune · ' + (error instanceof Error ? error.message : String(error)));
      }
    }));
  }

  register('selectRun', pick);
  register('findMain', findMain);
  register('pinTarget', async id => {
    if (id === current) return pin();
    const target = targets().find(item => key(item) === id);
    if (target) await pin(target);
  });
  for (const debugging of [false, true]) {
    const command = debugging ? 'debug' : 'run';
    register(command, async arg => {
      const target = arg instanceof Row ? arg.target : chosen();
      if (arg instanceof Row) await pin(target);
      await start(target, debugging);
    });
    register(command + 'Current', async arg => {
      const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri;
      if (!uri) return pick();
      const target = targetForFile(uri);
      await start(target, debugging);
    });
  }
  register('stopRun', async () => {
    const session = vscode.debug.activeDebugSession;
    if (session) await vscode.debug.stopDebugging(session);
  });
  register('editRun', async arg => {
    const target = arg instanceof Row ? arg.target : arg instanceof vscode.Uri ? targetForFile(arg) : chosen();
    if (!target) return vscode.commands.executeCommand('workbench.action.debug.configure');
    await showRunEditor(context, { ...target, config: await pythonModule(target) }, async (configuration, action) => {
      if (action === 'save') {
        launches = configuredTargets();
        await pin({ ...target, source: 'launch', config: configuration });
      } else await start(target, action === 'debug', configuration);
    });
  });

  const tree: vscode.TreeDataProvider<Row> = {
    onDidChangeTreeData: changes.event,
    getTreeItem: row => row,
    getChildren() {
      const rows = targets().map(t =>
        new Row(t.config.name, selected === key(t) ? 'check' : t.source === 'compound' ? 'layers' : 'debug-alt', 'gotune.pinTarget', t));
      const follow = new Row('当前文件', selected === current ? 'check' : 'file-code', 'gotune.pinTarget');
      follow.description = active?.config.name ?? '未识别入口';
      return [follow, ...rows, new Row('查找 Go 入口…', 'search', 'gotune.findMain'),
        new Row('选择并启动调试…', 'debug-start', 'workbench.action.debug.selectandstart'),
        new Row('原生调试配置…', 'gear', 'workbench.action.debug.configure')];
    }
  };
  context.subscriptions.push(changes, vscode.window.registerTreeDataProvider('gotune.launchers', tree),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('launch')) { launches = configuredTargets(); refresh(); }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      launches = configuredTargets();
      discovered = discovered.filter(t => vscode.workspace.workspaceFolders?.includes(t.folder!));
      active = editorTarget(vscode.window.activeTextEditor?.document);
      refresh();
    }),
    vscode.window.onDidChangeActiveTextEditor(updateEditor),
    vscode.workspace.onDidOpenTextDocument(doc => {
      if (doc === vscode.window.activeTextEditor?.document) updateEditor();
    }),
    vscode.workspace.onDidSaveTextDocument(doc => {
      if (doc === vscode.window.activeTextEditor?.document) updateEditor();
    }),
    vscode.debug.onDidChangeActiveDebugSession(refresh),
    vscode.languages.registerCodeLensProvider([{ scheme: 'file', language: 'go' }, { scheme: 'file', language: 'python' }], {
      provideCodeLenses(doc) {
        if (doc.fileName.endsWith('_test.go')) return [];
        const offset = doc.languageId === 'go' ? mainOffset(doc.getText()) :
          doc.getText().search(/^if\s+__name__\s*==\s*(['"])__main__\1\s*:/m);
        if (offset < 0) return [];
        const pos = doc.positionAt(offset);
        return [['▶ 运行', 'runCurrent'], ['调试', 'debugCurrent'], ['编辑配置', 'editRun']].map(([title, id]) =>
          new vscode.CodeLens(new vscode.Range(pos, pos), { title, command: 'gotune.' + id, arguments: [doc.uri] }));
      }
    }));
  refresh();
}
