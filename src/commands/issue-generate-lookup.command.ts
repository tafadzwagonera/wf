import { Optional } from '@nestjs/common';
import { Command, CommandRunner, Option } from 'nest-commander';
import { ConfigService } from '@nestjs/config';
import { COMMAND_DOCS } from '../common/docs/command-docs.registry';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LoggerService } from '../common/logger/logger.service';
import { DryRunPreviewService } from '../common/preview/dry-run-preview.service';
import { ValidationError, FileSystemError } from '../common/utils/errors';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import { parseReposOption } from './utils/repos-option';
import { resolveRepoBasePath } from '../agents/utils';
import { resolveArtifactDir } from '../common/utils/wf-paths';
import { type GeneratedTicketSourceManifest } from '../common/utils/generated-ticket-artifact';

interface IssueGenerateLookupOptions {
  tracker?: string;
  repos?: string[];
  silent?: boolean;
}
/**
 * Command to inspect reversible source manifests for generated ticket artifacts.
 */
@Command({
  name: 'issue:generate:lookup',
  description: 'Lookup the original source list for a generated ticket artifact hash.',
  arguments: '<token>',
  options: { isDefault: false },
})
export class IssueGenerateLookupCommand extends CommandRunner {
  constructor(
    private readonly configService: ConfigService,
    private readonly logger: LoggerService,
    private readonly dryRunPreview: DryRunPreviewService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter()
  ) {
    super();
  }

  async run(passedParams: string[], options?: IssueGenerateLookupOptions): Promise<void> {
    if (!options?.silent) this.presenter.commandHeader(COMMAND_DOCS['issue:generate:lookup']);

    await executeAsyncWithCatch({ fn: async () => {
      const { token, artifactDir } = this.resolveInputs(passedParams, options);
      const manifests = this.findMatchingManifests(artifactDir, token);

      if (manifests.length === 0) {
        throw new FileSystemError(
          `No generated ticket source manifest found for token '${token}' under ${artifactDir}.`
        );
      }

      this.renderLookupResults(token, artifactDir, manifests);
    } });
  }

  private resolveInputs(
    passedParams: string[],
    options?: IssueGenerateLookupOptions
  ): { token: string; artifactDir: string } {
    const token = passedParams[0]?.trim();
    if (!token) {
      throw new ValidationError('A token or hash is required');
    }

    const trackerName = options?.tracker || this.configService.get<string>('tracker', 'jira');
    const artifactBaseDir = resolveRepoBasePath(options?.repos?.[0]);
    const artifactDir = resolveArtifactDir(artifactBaseDir, trackerName);

    if (!fs.existsSync(artifactDir)) {
      throw new FileSystemError(`No generated artifacts found under ${artifactDir}.`);
    }

    return { token, artifactDir };
  }

  @Option({
    flags: '-r, --repos <repos...>',
    description: 'Space-separated repositories; only the first repo is used for lookup scope. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects)',
  })
  parseRepos(val: string | string[], previous: string[] = []): string[] {
    return parseReposOption(val, previous);
  }

  @Option({
    flags: '-s, --silent',
    description: 'Suppress decorative output; emits no header',
  })
  parseSilent(): boolean {
    return true;
  }

  @Option({
    flags: '-t, --tracker <tracker>',
    description: 'Platform namespace to inspect',
  })
  parseTracker(val: string): string {
    return val;
  }

  private findMatchingManifests(artifactDir: string, token: string): GeneratedTicketSourceManifest[] {
    const manifestPaths = fs
      .readdirSync(artifactDir)
      .filter(name => name.endsWith('.sources.json'))
      .map(name => path.join(artifactDir, name));

    const results: GeneratedTicketSourceManifest[] = [];
    for (const manifestPath of manifestPaths) {
      const manifest = this.safeReadManifest(manifestPath);
      if (!manifest) continue;

      const matchesByHash = typeof manifest.hash === 'string' && manifest.hash.trim().toLowerCase() === token.trim().toLowerCase();

      if (matchesByHash) {
        results.push(manifest);
      }
    }
    return results;
  }

  private safeReadManifest(manifestPath: string): GeneratedTicketSourceManifest | null {
    if (!fs.existsSync(manifestPath)) return null;

    const raw = fs.readFileSync(manifestPath, 'utf-8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || !('hash' in parsed)) return null;
    return parsed as GeneratedTicketSourceManifest;
  }

  private renderLookupResults(token: string, artifactDir: string, manifests: GeneratedTicketSourceManifest[]): void {
    this.dryRunPreview.showHeader('issue:generate:lookup', token);
    this.presenter.progress(`  Scope   : ${artifactDir}`);
    this.presenter.progress(`  Matches : ${manifests.length}`);

    for (const [index, manifest] of manifests.entries()) {
      this.renderManifestEntry(index, manifest);
    }
    this.logger.success(`Resolved ${manifests.length} generated artifact(s)`);
  }

  private renderManifestEntry(index: number, manifest: GeneratedTicketSourceManifest): void {
    this.presenter.note('info', `\n  [${index + 1}] ${path.basename(manifest.artifactPath)}`, 0);
    this.presenter.progress(`     Hash    : ${manifest.hash}`);
    this.presenter.progress(`     Created : ${manifest.createdAt}`);
    this.presenter.progress(`     Format  : ${manifest.format}`);
    this.renderManifestSources(manifest.sources);
  }

  private renderManifestSources(sources: string[]): void {
    this.presenter.progress('     Sources :');
    if (sources.length === 0) {
      this.presenter.accent('       1. <none recorded>');
      return;
    }
    for (const [i, source] of sources.entries()) {
      this.presenter.accent(`       ${i + 1}. ${source}`);
    }
  }
}
