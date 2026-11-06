import * as vscode from 'vscode';
import { AnalysisContextInput, buildAnalysisContext } from './analysisContext';
import {
  CompareProfilesInput, PageInput, ProfileToolError, ProfileTools, ProfileToolState, QueryProfileInput
} from './profileTools';

export function registerProfileTools(
  context: vscode.ExtensionContext,
  readState: () => ProfileToolState,
  readAnalysisContext: () => AnalysisContextInput
): void {
  const profiles = new ProfileTools(readState);
  const register = <T>(name: string, message: string, read: (input: T) => unknown): void => {
    context.subscriptions.push(vscode.lm.registerTool<T>(name, {
      prepareInvocation() {
        return { invocationMessage: message };
      },
      invoke(options, token) {
        if (token.isCancellationRequested) throw new vscode.CancellationError();
        let result: unknown;
        try {
          result = read(options.input);
        } catch (error) {
          if (!(error instanceof ProfileToolError)) throw error;
          result = { status: 'error', code: error.code, message: error.message };
        }
        if (token.isCancellationRequested) throw new vscode.CancellationError();
        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(JSON.stringify(result))
        ]);
      }
    }));
  };
  register<PageInput>('gotune_getAnalysisContext', '正在读取 GoTune 运行目标与采集入口', input => ({
    ...buildAnalysisContext(readAnalysisContext()),
    captures: profiles.list(input)
  }));
  register<PageInput>('gotune_listProfiles', '正在读取 GoTune 采集记录', input => profiles.list(input));
  register<QueryProfileInput>('gotune_queryProfile', '正在查询 GoTune 性能证据', input => profiles.query(input));
  register<CompareProfilesInput>('gotune_compareProfiles', '正在比较 GoTune 性能采集', input => profiles.compare(input));
}
