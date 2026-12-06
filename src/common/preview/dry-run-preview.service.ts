import { Injectable, Optional } from '@nestjs/common';
import { DryRunPresenter } from '../presentation/dry-run-presenter.service';
import {
  ApiCallPreview,
  DryRunSummary,
  FileReadPreview,
  FileWritePreview,
  GitOperationPreview,
} from './preview.interfaces';

/**
 * Service for displaying dry-run previews with consistent formatting across
 * all issue:* commands.
 */
@Injectable()
export class DryRunPreviewService {
  constructor(@Optional() private readonly presenter: DryRunPresenter = new DryRunPresenter()) {}

  /**
   * Display the dry-run mode header
   * @param commandName Name of the command being previewed
   * @param label Optional description suffix (e.g., the ticket key)
   */
  showHeader(commandName: string, label?: string): void {
    this.presenter.header(commandName, label);
  }

  /**
   * Display a preview of an outbound HTTP / platform API call
   * @param preview API call details
   */
  previewApiCall(preview: ApiCallPreview): void {
    this.presenter.apiCall(preview);
  }

  /**
   * Display a preview of a file that would be written
   * @param preview File write details
   */
  previewFileWrite(preview: FileWritePreview): void {
    this.presenter.fileWrite(preview);
  }

  /**
   * Display a preview of a file that would be read
   * @param preview File read details
   */
  previewFileRead(preview: FileReadPreview): void {
    this.presenter.fileRead(preview);
  }

  /**
   * Display a preview of a git operation
   * @param preview Git operation details
   */
  previewGitOperation(preview: GitOperationPreview): void {
    this.presenter.gitOperation(preview);
  }

  /**
   * Display the summary section with statistics
   * @param summary Aggregated counts for the operation
   */
  showSummary(summary: DryRunSummary): void {
    this.presenter.summary(summary);
  }

  /**
   * Display a final validation success message
   * @param hint Optional action hint (e.g., "remove --dry-run to execute")
   */
  showValidationResult(hint = 'Remove --dry-run to execute'): void {
    this.presenter.validationResult(hint);
  }

  /**
   * Display a stage separator for multi-stage previews (issue)
   * @param stageName Display name for the stage
   */
  showStageHeader(stageName: string): void {
    this.presenter.stageHeader(stageName);
  }

  /**
   * Display a note that a stage is skipped
   * @param reason Why the stage is skipped
   */
  showSkipped(reason: string): void {
    this.presenter.skipped(reason);
  }

  /**
   * Display a note that a stage has no side effects
   */
  showNoSideEffects(): void {
    this.presenter.noSideEffects();
  }

  /**
   * Display a dim indented preview of what the live command would print on success
   * @param lines Lines the live command would emit
   */
  showTerminalOutput(lines: string[]): void {
    this.presenter.terminalOutput(lines);
  }
}
