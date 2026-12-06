import { Injectable, Optional } from '@nestjs/common';
import {
  ApiCallPreview,
  DryRunSummary,
  FileReadPreview,
  FileWritePreview,
  GitOperationPreview,
} from '../preview/preview.interfaces';
import { ConsolaService } from './consola.service';
import { colors } from './theme';

const screenOnly = { logToFile: false } as const;

const PAYLOAD_LINE_PREFIX = '       ';

const gitOperationIcons: Record<GitOperationPreview['operation'], string> = {
  commit: '🔧',
  branch: '🌿',
  checkout: '🔀',
  push: '🚀',
};

const buildSummaryParts = (summary: DryRunSummary): string[] => {
  const parts: string[] = [];
  if (summary.apiCallCount > 0) parts.push(`${summary.apiCallCount} API call${summary.apiCallCount !== 1 ? 's' : ''}`);
  if (summary.fileCreatedCount > 0) parts.push(`${summary.fileCreatedCount} file${summary.fileCreatedCount !== 1 ? 's' : ''} created`);
  if (summary.fileModifiedCount > 0) parts.push(`${summary.fileModifiedCount} file${summary.fileModifiedCount !== 1 ? 's' : ''} modified`);
  if (summary.gitOperationCount > 0) parts.push(`${summary.gitOperationCount} git op${summary.gitOperationCount !== 1 ? 's' : ''}`);
  return parts;
};

@Injectable()
export class DryRunPresenter {
  constructor(@Optional() private readonly consola: ConsolaService = new ConsolaService()) {}

  header(commandName: string, label?: string): void {
    const suffix = label ? ` ${label}` : '';
    this.consola.print(colors.bold(colors.blue(`\n🔍 Dry Run  ${commandName}${suffix}`)), screenOnly);
    this.consola.print(colors.gray('   no changes will be made\n'), screenOnly);
  }

  apiCall(preview: ApiCallPreview): void {
    this.consola.print(
      `  📡 ${colors.gray(preview.method)} ${preview.endpoint}` + colors.gray(`  [${preview.platform}]`), screenOnly);
    this.consola.print(colors.gray(`     ↳ ${preview.description}`), screenOnly);
    if (preview.estimatedResponse) this.estimatedResponse(preview.estimatedResponse);
    if ((preview.payloadPreviewLines?.length ?? 0) > 0) this.consola.print(colors.gray('     ↳ Payload:'), screenOnly);
    for (const line of preview.payloadPreviewLines ?? []) {
      this.consola.print(colors.gray(`${PAYLOAD_LINE_PREFIX}${line}`), screenOnly);
    }
  }

  private estimatedResponse(response: string): void {
    for (const [i, line] of response.split('\n').entries()) {
      this.consola.print(colors.gray(`     ${i === 0 ? '↳ Response: ' : ''}${line}`), screenOnly);
    }
  }

  fileWrite(preview: FileWritePreview): void {
    const opLabel = preview.operation === 'overwrite' ? colors.magenta('overwrite') : colors.green('create');
    this.consola.print(`  📝 ${opLabel} ${preview.filePath}`, screenOnly);
    if (!preview.contentPreview) return;
    const allLines = preview.contentPreview.split('\n');
    for (const line of allLines.slice(0, 10)) this.consola.print(colors.gray(`       ${line}`), screenOnly);
    if (allLines.length > 10) this.consola.print(colors.gray('       ...'), screenOnly);
  }

  fileRead(preview: FileReadPreview): void {
    const status = preview.exists ? colors.green('exists') : colors.red('not found — will be fetched');
    this.consola.print(`  📖 ${preview.filePath}` + colors.gray(`  [${status}]`), screenOnly);
  }

  gitOperation(preview: GitOperationPreview): void {
    this.consola.print(
      `  ${gitOperationIcons[preview.operation]} git ${preview.operation}` + colors.gray(`  ${preview.description}`), screenOnly);
  }

  summary(summary: DryRunSummary): void {
    const parts = buildSummaryParts(summary);
    if (parts.length > 0) this.consola.print(colors.gray(`\n  ${parts.join(' · ')}`), screenOnly);
    if (summary.terminalOutputLines && summary.terminalOutputLines.length > 0) {
      this.terminalOutput(summary.terminalOutputLines);
    }
  }

  validationResult(hint: string): void {
    this.consola.print(colors.green(`✔ ${hint}\n`), screenOnly);
  }

  stageHeader(stageName: string): void {
    this.consola.print(colors.bold(colors.blue(`\n  [${stageName.toUpperCase()}]`)), screenOnly);
  }

  skipped(reason: string): void {
    this.consola.print(colors.gray(`     ↷ Skipped — ${reason}`), screenOnly);
  }

  noSideEffects(): void {
    this.consola.print(colors.gray('     Display-only stage — no side effects'), screenOnly);
  }

  terminalOutput(lines: string[]): void {
    if (lines.length === 0) return;
    this.consola.print(colors.gray('\n  Terminal output preview:'), screenOnly);
    for (const line of lines) this.consola.print(colors.gray(`  │ ${line}`), screenOnly);
  }
}
