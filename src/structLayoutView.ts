import { controlStyles } from './uiStyles';
import * as vscode from 'vscode';
import { StructLayoutField, StructLayoutResult } from './structLayout';

export function showStructLayoutPanel(result: StructLayoutResult, editing?: {
  document: vscode.TextDocument;
  version: number;
  source: string;
  recheck(): Promise<StructLayoutResult>;
}): void {
  const panel = vscode.window.createWebviewPanel(
    'gotune.structLayout',
    `GoTune: ${result.name} 结构体布局`,
    vscode.ViewColumn.Beside,
    { enableScripts: true }
  );
  const sizeDifference = result.size - result.optimizedSize;
  const currentPadding = totalPadding(result.fields);
  const candidatePadding = totalPadding(result.optimizedFields);
  const isModuleCache = /[\\/]pkg[\\/]mod[\\/]/.test(result.file);
  const canPreview = Boolean(editing && result.optimizedSource && sizeDifference > 0);
  const canApply = canPreview && result.safeToApply && !isModuleCache
    && Boolean(vscode.workspace.getWorkspaceFolder(editing!.document.uri));
  const nonce = Math.random().toString(36).slice(2);
  const scheme = `gotune-layout-${nonce}`;
  const preview = vscode.Uri.from({ scheme, path: `/${result.name}.go` });
  const provider = canPreview ? vscode.workspace.registerTextDocumentContentProvider(scheme, {
    provideTextDocumentContent: () => result.optimizedSource!
  }) : undefined;
  panel.onDidDispose(() => provider?.dispose());
  let busy = false;
  panel.webview.onDidReceiveMessage(async (message) => {
    if (!editing || busy || (message?.command !== 'preview' && message?.command !== 'apply')) return;
    if (!canPreview || (message.command === 'apply' && !canApply)) return;
    busy = true;
    try {
      const document = await vscode.workspace.openTextDocument(editing.document.uri);
      const checkSource = () => {
        if (document.version !== editing.version || document.getText() !== editing.source) {
          throw new Error('源码已变化，请重新检查布局。');
        }
      };
      checkSource();
      if (message.command === 'preview') {
        await vscode.commands.executeCommand('vscode.diff', document.uri, preview, `${result.name} 字段排列`);
      } else {
        const latest = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Window, title: 'GoTune：检查字段排列', cancellable: false },
          () => editing.recheck()
        );
        checkSource();
        if (!latest.safeToApply || latest.optimizedSource !== result.optimizedSource) {
          throw new Error('包内代码或布局已变化，请重新检查。');
        }
        const edit = new vscode.WorkspaceEdit();
        edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount - 1,
          document.lineAt(document.lineCount - 1).text.length), latest.optimizedSource!);
        if (!await vscode.workspace.applyEdit(edit)) throw new Error('未能应用字段排列。');
        await vscode.window.showTextDocument(document);
        await panel.webview.postMessage({ command: 'applied' });
        return;
      }
    } catch (error) {
      void vscode.window.showErrorMessage(`GoTune：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      busy = false;
      await panel.webview.postMessage({ command: 'ready' });
    }
  });
  panel.webview.html = `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
<style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:20px}
h1{font-size:20px}.cards{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0}.card{min-width:145px;background:var(--vscode-editor-inactiveSelectionBackground);padding:10px 12px}.card strong{display:block;font-size:20px}
.layout section{margin-top:24px}table{width:100%;border-collapse:collapse}th,td{text-align:right;padding:7px 8px;border-bottom:1px solid var(--vscode-panel-border)}th:nth-child(2),td:nth-child(2),th:nth-child(3),td:nth-child(3){text-align:left}.padding{color:var(--vscode-editorWarning-foreground);font-weight:600}
.notice{border-left:3px solid var(--vscode-charts-blue);padding:9px 12px;background:var(--vscode-textBlockQuote-background);margin:12px 0}.warning{border-left-color:var(--vscode-editorWarning-foreground)}
.path,.note{color:var(--vscode-descriptionForeground);font-size:12px}.path{word-break:break-all}pre{white-space:pre-wrap;background:var(--vscode-textCodeBlock-background);padding:12px}
button{border:0;padding:7px 12px;margin-right:8px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);cursor:pointer}button:disabled{opacity:.5;cursor:default}details{margin:10px 0;color:var(--vscode-descriptionForeground)}
${controlStyles}
</style></head><body>
<h1>${escapeHtml(result.name)} 结构体内存布局</h1>
<div class="path">${escapeHtml(result.file)}:${result.line}</div>
<div class="cards">
  <div class="card"><strong>${result.size} B</strong><span>当前大小</span></div>
  <div class="card"><strong>${currentPadding} B</strong><span>当前填充合计</span></div>
  <div class="card"><strong>${result.optimizedSize} B</strong><span>候选顺序大小</span></div>
  <div class="card"><strong>${sizeDifference} B</strong><span>大小差值</span></div>
</div>
<p class="note">按字段对齐计算内存大小。</p>
${canPreview ? `<p><button data-command="preview">预览修改</button><button data-command="apply" ${canApply ? '' : 'disabled'}>应用排列</button></p>` : ''}
${!result.safeToApply && sizeDifference > 0 ? `<details><summary>无法自动应用的原因</summary><ul>${(result.safetyReasons ?? []).map(reason => `<li>${escapeHtml(reason)}</li>`).join('')}</ul></details>` : ''}
${isModuleCache ? '<div class="notice warning">这是第三方依赖源码，无法自动应用排列。</div>' : ''}
<div class="layout"><section><h2>当前布局</h2>${layoutTable(result.fields)}</section>
<section><h2>候选重排布局</h2><p class="note">候选填充合计：${candidatePadding} B</p>${layoutTable(result.optimizedFields)}</section></div>
<script nonce="${nonce}">
const vscode=acquireVsCodeApi();
let applied=false;
const buttons=[...document.querySelectorAll('button[data-command]')];
buttons.forEach(button=>{button.dataset.available=String(!button.disabled);button.addEventListener('click',()=>{buttons.forEach(item=>item.disabled=true);vscode.postMessage({command:button.dataset.command})})});
window.addEventListener('message',event=>{if(event.data?.command==='applied')applied=true;if(event.data?.command==='ready')buttons.forEach(button=>button.disabled=applied||button.dataset.available!=='true')});
</script></body></html>`;
}

function totalPadding(fields: StructLayoutField[]): number {
  return fields.reduce((sum, field) => sum + field.padding, 0);
}

function layoutTable(fields: StructLayoutField[]): string {
  return `<table><thead><tr><th>偏移</th><th>字段</th><th>类型</th><th>大小</th><th>对齐</th><th>后置填充</th></tr></thead><tbody>
${fields.map((field) => `<tr><td>${field.offset}</td><td>${escapeHtml(field.name)}</td><td>${escapeHtml(field.type)}</td><td>${field.size}</td><td>${field.align}</td><td class="${field.padding ? 'padding' : ''}">${field.padding}</td></tr>`).join('')}
</tbody></table>`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
