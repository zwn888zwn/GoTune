import { controlStyles } from './uiStyles';
import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { applyForm, entryField, mergeLaunch, runForm } from './runConfig';
import type { Target } from './run';

type Action = 'save' | 'run' | 'debug';

export async function showRunEditor(context: vscode.ExtensionContext, target: Target,
  submit: (config: vscode.DebugConfiguration, action: Action) => Promise<void>): Promise<void> {
  const { config, folder, source } = target;
  const native = async () => {
    if (folder && source !== 'file') {
      const uri = vscode.Uri.joinPath(folder.uri, '.vscode', 'launch.json');
      await vscode.window.showTextDocument(uri);
    } else await vscode.commands.executeCommand('workbench.action.debug.configure');
  };
  if (!folder || source === 'compound' || config.request !== 'launch') return native();
  let fields;
  try { fields = runForm(config); } catch { return native(); }
  const html = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(context.extensionUri, 'resources', 'runEditor.html'));
  const panel = vscode.window.createWebviewPanel('gotune.runEditor', '运行与调试 · ' + config.name,
    vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
  const uri = vscode.Uri.joinPath(folder.uri, '.vscode', 'launch.json');
  let busy = false;
  let closed = false;
  panel.onDidDispose(() => { closed = true; });
  panel.webview.onDidReceiveMessage(async message => {
    if (message.type === 'ready') {
      await panel.webview.postMessage({ fields, folder: folder.name, adapter: config.type,
        entry: entryField(config), stringArgs: typeof config.args === 'string' });
      return;
    }
    if (message.type === 'close') { panel.dispose(); return; }
    if (busy) return;
    busy = true;
    try {
      if (message.type === 'native') { await native(); return; }
      if (!['run', 'debug', 'save'].includes(message.type)) return;
      const updated = applyForm(config, message.fields);
      if (message.type === 'save') {
        const open = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === uri.toString());
        if (open?.isDirty) throw new Error('launch.json 还有未保存的修改，请先保存');
        const launch = vscode.workspace.getConfiguration('launch', folder.uri);
        const inspect = launch.inspect<vscode.DebugConfiguration[]>('configurations');
        const multi = !!vscode.workspace.workspaceFile;
        const entries = (multi ? inspect?.workspaceFolderValue : inspect?.workspaceValue) ?? [];
        const next = mergeLaunch(entries, source === 'launch' ? config : undefined, updated);
        await launch.update('configurations', next, multi ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Workspace);
      }
      await submit(updated, message.type);
      if (message.type === 'save') panel.dispose();
    } catch (error) {
      if (!closed) await panel.webview.postMessage({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      busy = false;
      if (!closed) void panel.webview.postMessage({ done: true });
    }
  });
  panel.webview.html = Buffer.from(html).toString('utf8').replace('/* CONTROL_STYLES */', controlStyles).replaceAll('NONCE', randomBytes(16).toString('hex'));
}
