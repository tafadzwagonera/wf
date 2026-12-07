import { Injectable, Optional } from '@nestjs/common';
import { ConsolaService } from './consola.service';
import { colors, provenanceColors } from './theme';
import { buildCodeReviewPresentation } from '../../review/code-review-post-processing';
import { formatApprovalVerdict } from '../../review/derive-approval';
import {
  formatIssueSeverityLabel, isBlockingIssue, resolveDisplayedSeverity,
} from '../../review/risk-adjusted-severity';
import { formatEvidenceCitation, formatIssueFileLocation, formatUiEvidenceCitation } from '../types/review.schema';
import { formatReviewCallStack, formatReviewStateTransition } from '../../integrations/ai/review-trace';
import type { CodeIssue, CodeReview } from '../types/review.schema';
import type { UiVerificationReport } from '../types/ui-probe.schema';
import { formatUiVerificationLines } from '../../review/ui-verification-report-format';
import {
  BEST_EFFORT_TEXT,
  HINDRANCE_TEXT,
  PROVENANCE_LABELS,
  TRACE_DETAIL_LINES,
} from './review-presenter.types';
import type { SectionLabel, TraceProvenance } from './review-presenter.types';

@Injectable()
export class ReviewPresenter {
  constructor(@Optional() private readonly consola: ConsolaService = new ConsolaService()) {}
  /**
   * Render a full review to the terminal.
   * @param review Parsed AI review result
   * @param uiVerification UI verification outcome shown as its own block when present
   */
  displayReview(review: CodeReview, uiVerification?: UiVerificationReport): void {
    const presentation = buildCodeReviewPresentation(review);

    this.consola.print(colors.bold('Summary:'));
    this.consola.print(colors.bold(colors.cyan('  ' + review.summary)));
    this.displayIssueRows(presentation.issueRows);
    this.displayUiVerification(uiVerification);

    this.consola.print(colors.bold('\nCall Stack:'));
    this.consola.print(this.formatCallStackInline(review));
    this.consola.print(colors.bold('\nState Transition:'));
    this.consola.print(this.formatStateTransitionInline(review));

    this.displaySuggestions(presentation.unmatchedSuggestions);
    this.displayApprovalStatus(review);
    this.consola.print('');
  }

  /**
   * Return the supporting note lines for a trace section based on provenance.
   * @param review Parsed AI review result
   * @param colorized Whether terminal colors should be applied
   * @param sectionLabel Human-friendly section label
   * @returns Supporting note lines for the trace section
   */
  formatTraceSectionNotes(review: CodeReview, colorized: boolean, sectionLabel: SectionLabel): readonly string[] {
    return this.buildTraceSectionNotes(review, colorized, sectionLabel);
  }

  private buildTraceSectionNotes(
    review: CodeReview,
    colorized: boolean,
    sectionLabel: SectionLabel
  ): readonly string[] {
    return this.composeTraceSectionNotes(review, colorized, sectionLabel);
  }

  private composeTraceSectionNotes(
    review: CodeReview,
    colorized: boolean,
    sectionLabel: SectionLabel
  ): readonly string[] {
    const provenance = this.resolveTraceProvenance(review);
    const baseNotes = this.buildTraceSectionBaseNotes(review, colorized);
    return provenance === 'best-effort'
      ? this.buildBestEffortTraceSectionNotes(baseNotes, sectionLabel, colorized)
      : this.buildStandardTraceSectionNotes(baseNotes, provenance, sectionLabel, colorized);
  }

  private buildTraceSectionBaseNotes(review: CodeReview, colorized: boolean): string[] {
    const repairNote = this.formatRepairStrategyNote(review, colorized);
    const provenanceNote = this.formatTraceProvenanceNote(review, colorized);
    return repairNote ? [repairNote, provenanceNote] : [provenanceNote];
  }

  private buildBestEffortTraceSectionNotes(
    baseNotes: string[],
    sectionLabel: SectionLabel,
    colorized: boolean
  ): readonly string[] {
    return [...baseNotes, this.formatBestEffortNote(
      BEST_EFFORT_TEXT[sectionLabel], HINDRANCE_TEXT[sectionLabel], colorized,
    )];
  }

  private buildStandardTraceSectionNotes(
    baseNotes: string[],
    provenance: TraceProvenance,
    sectionLabel: SectionLabel,
    colorized: boolean
  ): readonly string[] {
    return [...baseNotes, this.formatTraceDetailNote(provenance, sectionLabel, colorized)];
  }

  private displayUiVerification(report: UiVerificationReport | undefined): void {
    if (!report) return;
    const [heading, ...details] = formatUiVerificationLines(report);
    this.consola.print(colors.bold('\n' + heading + ':'));
    for (const line of details) this.consola.print(colors.gray('  ' + line));
  }

  private displayEvidence(evidence: CodeIssue['evidence']): void {
    if (!evidence?.length) return;
    this.consola.print(colors.gray('    Evidence: ' + evidence.map(formatEvidenceCitation).join('; ')));
  }

  private displayAllEvidence(issue: CodeIssue): void {
    this.displayEvidence(issue.evidence);
    this.displayUiEvidence(issue.uiEvidence);
  }

  private displayUiEvidence(uiEvidence: CodeIssue['uiEvidence']): void {
    if (!uiEvidence?.length) return;
    this.consola.print(colors.gray('    UI evidence: ' + uiEvidence.map(formatUiEvidenceCitation).join('; ')));
  }

  private displayIssueRows(rows: ReturnType<typeof buildCodeReviewPresentation>['issueRows']): void {
    if (rows.length === 0) {
      this.consola.print(colors.green('\n✔ No issues found'));
      return;
    }
    this.consola.print(colors.bold('\nIssues Found:'));
    for (const { issue, suggestion } of rows) {
      const severity = resolveDisplayedSeverity(issue);
      const color = this.resolveSeverityColor(severity);
      this.consola.print(color('  [' + formatIssueSeverityLabel(issue) + '] ' + issue.message));
      if (issue.file) this.consola.print(colors.gray('    File: ' + formatIssueFileLocation(issue)));
      this.displayAllEvidence(issue);
      if (suggestion) this.consola.print(colors.cyan('    Suggestion: ' + suggestion));
    }
  }

  private displaySuggestions(suggestions: string[]): void {
    if (suggestions.length === 0) {
      this.consola.print(colors.green('\n✔ No suggestions'));
      return;
    }
    this.consola.print(colors.bold('\nSuggestions:'));
    for (const s of suggestions) this.consola.print(colors.cyan('  💡 ' + s));
  }

  private displayApprovalStatus(review: CodeReview): void {
    const verdict = review.approved
      ? colors.green('✔ ' + formatApprovalVerdict(review))
      : colors.red('✗ ' + formatApprovalVerdict(review));
    this.consola.print(colors.bold('\nApproval Status:') + ' ' + verdict);
    if (review.approved) return;
    const hasBlockingIssue = review.issues.some(isBlockingIssue);
    this.consola.print(colors.yellow(hasBlockingIssue
      ? '\n⚠ Address the issues above before proceeding'
      : '\n⚠ The reviewer vetoed approval; see the reason on the verdict line'));
  }

  private resolveSeverityColor(severity: string): (value: string) => string {
    switch (severity) {
      case 'error':
        return colors.red;
      case 'warning':
        return colors.yellow;
      default:
        return colors.blue;
    }
  }

  private colorizeBranch(branch: string): string {
    return colors.blueBright(branch);
  }

  private colorizeMutedLine(line: string): string {
    return colors.gray(line);
  }

  private colorizeTraceLine(line: string): string {
    if (!line.trim()) return line;
    if (this.isBranchLine(line)) return this.colorizeBranchLine(line);
    if (this.isLabelLine(line)) return this.colorizeLabelLine(line);
    if (this.isKeyValueLine(line)) return this.colorizeKeyValueLine(line);
    return colors.gray(line);
  }

  private isBranchLine(line: string): boolean {
    return /^(\s*)(├─|└─)\s*(.*)$/.test(line);
  }

  private isLabelLine(line: string): boolean {
    return /^(\s*)(from|to|captured|changes):\s*(.*)$/.test(line);
  }

  private isKeyValueLine(line: string): boolean {
    return /^(\s*)(.+?)\s*=\s*(.*)$/.test(line);
  }

  private colorizeBranchLine(line: string): string {
    const match = /^(\s*)(├─|└─)\s*(.*)$/.exec(line);
    if (!match) return colors.gray(line);
    const [, indent, branch, rest] = match;
    return indent + this.colorizeBranch(branch) + ' ' + colors.gray(rest);
  }

  private colorizeLabelLine(line: string): string {
    const match = /^(\s*)(from|to|captured|changes):\s*(.*)$/.exec(line);
    if (!match) return colors.gray(line);
    const [, indent, label, rest] = match;
    return (indent + colors.cyan(label + ':') + ' ' + (rest ? colors.gray(rest) : '')).trimEnd();
  }

  private colorizeKeyValueLine(line: string): string {
    const match = /^(\s*)(.+?)\s*=\s*(.*)$/.exec(line);
    if (!match) return colors.gray(line);
    const [, indent, key, rest] = match;
    return indent + colors.cyan(key) + ' = ' + colors.gray(rest);
  }

  private formatCallStackInline(review: CodeReview): string {
    const lines = [...this.formatTraceSectionNotes(review, true, 'call stack')];
    const callStack = formatReviewCallStack(review.callStack);

    if (!callStack.length) {
      lines.push(this.colorizeMutedLine('  (no structured call stack was returned)'));
      return lines.join('\n');
    }

    lines.push(...callStack.map(line => `  ${this.colorizeTraceLine(line)}`));

    return lines.join('\n');
  }

  private formatStateTransitionInline(review: CodeReview): string {
    const lines = [...this.formatTraceSectionNotes(review, true, 'state transition')];
    const stateTransition = formatReviewStateTransition(review.stateTransition);

    if (!stateTransition.length) {
      lines.push(this.colorizeMutedLine('  (no structured state transition was returned)'));
      return lines.join('\n');
    }

    lines.push(...stateTransition.map(line => `  ${this.colorizeTraceLine(line)}`));
    return lines.join('\n');
  }

  private resolveTraceProvenance(review: CodeReview): TraceProvenance {
    const hasStructuredTrace
      = Boolean(review.callStack?.length) || Object.keys(review.stateTransition ?? {}).length > 0;
    if (!hasStructuredTrace || review.traceProvenance === 'unavailable') {
      return 'unavailable';
    }

    if (review.executionMode === 'agent') {
      return 'evidence-based';
    }
    if (review.traceProvenance) {
      return review.traceProvenance;
    }
    return 'best-effort';
  }

  private formatTraceProvenanceNote(review: CodeReview, colorized: boolean): string {
    const provenance = this.resolveTraceProvenance(review);
    const modeLine = '  Execution mode: ' + (review.executionMode ?? 'standard');
    const line = '  ' + PROVENANCE_LABELS[provenance];
    const rendered = [modeLine, line];
    if (!colorized) return rendered.join('\n');

    const colorFn = provenanceColors[provenance] ?? colors.gray;
    return rendered.map(l => colorFn(l)).join('\n');
  }

  private formatTraceDetailNote(
    provenance: TraceProvenance, sectionLabel: SectionLabel, colorized: boolean
  ): string {
    const detail = TRACE_DETAIL_LINES[provenance](sectionLabel);
    const colorFn = provenanceColors[provenance] ?? colors.gray;
    return colorized ? colorFn('  ' + detail) : '  ' + detail;
  }

  private formatRepairStrategyNote(review: CodeReview, colorized: boolean): string | undefined {
    if (!review.repairStrategy) return undefined;
    const line = '  Repair strategy: ' + review.repairStrategy;
    return colorized ? colors.yellow(line) : line;
  }

  private formatBestEffortNote(bestEffortText: string, hindranceText: string, colorized: boolean): string {
    if (!colorized) {
      return `  ${bestEffortText}\n  ${hindranceText}`;
    }

    return [colors.yellow(`  ${bestEffortText}`), colors.gray(`  ${hindranceText}`)].join('\n');
  }
}
