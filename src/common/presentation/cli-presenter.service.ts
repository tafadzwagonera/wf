import { Injectable, Optional } from '@nestjs/common';
import { inspect } from 'node:util';
import { ConsolaService } from './consola.service';
import type { PresentationOptions } from './consola.service';
import type { CommandDocs } from '../docs/command-docs.registry';
import { renderExamplesSection } from '../utils/cli-help-render';
import { colors, outcomeStyles, stageIcons } from './theme';
import type { OutcomeType } from './theme';

interface SummaryEntry {
  label: string;
  value: string;
}

interface StageOptions extends PresentationOptions {
  icon?: string;
}

interface ListOptions extends PresentationOptions {
  indent?: number;
  bullet?: string;
}

const screenOnly = { logToFile: false } as const;

/**
 * Terminal presenter for CLI output. Methods that print a bare value, an accent line or an agent line
 * (`printValue`, `accent`, `agentLine`) are screen-only by default (`logToFile: false`); every other method also
 * appends the displayed line to the agent log. A caller can override either default with `logToFile`.
 */
@Injectable()
export class CliPresenter {
  constructor(@Optional() private readonly consola: ConsolaService = new ConsolaService()) {}

  stageHeader(stage: number, title: string, value: StageOptions | string = {}): void {
    const options = typeof value === 'string' ? { icon: value } : value;
    const icon = options.icon ?? stageIcons[stage];
    const prefix = icon ? icon + ' ' : '';
    this.consola.print(colors.bold(colors.yellow(`\n${prefix}STAGE ${stage}: ${title}`)), options);
  }

  separator(options: PresentationOptions & { glyph?: string } = {}): void {
    const { glyph, ...printOptions } = options;
    this.consola.print(colors.gray((glyph ?? '─').repeat(70)), printOptions);
  }

  progress(line: string, options: PresentationOptions = {}): void {
    this.consola.print(colors.gray(line), options);
  }

  outcome(type: OutcomeType, message: string, options: PresentationOptions = {}): void {
    const style = outcomeStyles[type];
    this.consola.print(style.color(`${style.icon} ${message}`), { ...options, level: style.level });
  }

  detail(label: string, value: string, options: PresentationOptions = {}): void {
    this.consola.print(colors.bold(`  ${label}:`) + ' ' + colors.cyan(value), options);
  }

  summaryBlock(entries: SummaryEntry[], options: PresentationOptions = {}): void {
    for (const entry of entries) this.detail(entry.label, entry.value, options);
  }

  heading(title: string, icon?: string, options: PresentationOptions = {}): void {
    this.consola.print(colors.bold(icon ? `${icon} ${title}` : title), options);
  }

  section(title: string, options: PresentationOptions = {}): void {
    this.consola.print(colors.bold(title), options);
  }

  list(title: string, items: readonly string[], options: ListOptions = {}): void {
    this.section(title, options);
    const prefix = ' '.repeat(options.indent ?? 2) + (options.bullet ?? '•') + ' ';
    for (const item of items) this.consola.print(prefix + item, options);
  }

  blank(options: PresentationOptions = {}): void {
    this.consola.print('', options);
  }

  note(level: OutcomeType, message: string, value: (PresentationOptions & { indent?: number }) | number = {}): void {
    const options = typeof value === 'number' ? { indent: value } : value;
    const style = outcomeStyles[level];
    this.consola.print(style.color(' '.repeat(options.indent ?? 2) + message), { ...options, level: style.level });
  }

  tagged(
    tag: string,
    level: OutcomeType | 'muted',
    message: string,
    value: (PresentationOptions & { indent?: number }) | string = {},
  ): void {
    const { indent = 0, ...options } = typeof value === 'string' ? { context: value } : value;
    this.printToned(level, `${' '.repeat(indent)}[${tag}] ${message}`, options);
  }

  savedTo(label: string, path: string, options: PresentationOptions = {}): void {
    this.detail(label, path, options);
  }

  warnOnIgnoredRepos(scope: string, repos?: string[]): void {
    if ((repos?.length ?? 0) <= 1) return;
    this.note('warning', `⚠ Only the first repository will be used for ${scope}. Ignoring: ${repos?.slice(1).join(', ')}`, 0);
  }

  requireNewRepositories(repos: ReadonlyArray<{ name: string; dir: string }>): void {
    this.note('warning', '\n  The plan requires new repositories that do not exist locally.', 0);
    this.note('warning', '  Please create each directory and its wf.config.* file before continuing.\n', 0);
    for (const repo of repos) {
      this.accent(`    ${repo.name}`);
      this.progress(`      Directory:  ${repo.dir}`);
      this.progress(`      Config:     ${repo.dir}/wf.config.ts  (or .js / .json / .yaml / .yml)`);
    }
  }

  confirmNewRepositories(repos: ReadonlyArray<{ dir: string }>): void {
    for (const repo of repos) this.note('success', `  Confirmed new repository: ${repo.dir}`, 0);
  }

  missingRepositories(missing: readonly string[]): void {
    this.note('error', '\n  The following repos are still missing:', 0);
    for (const entry of missing) this.note('error', `    - ${entry}`, 0);
    this.blank();
  }

  accent(message: string, options: PresentationOptions = {}): void {
    this.consola.print(colors.cyan(message), { ...screenOnly, ...options });
  }

  agentLine(label: string, message: string, tone: OutcomeType | 'muted' | 'accent', options: PresentationOptions = {}): void {
    this.printToned(tone, `  [${label}] ${message}`, { ...screenOnly, ...options });
  }

  private printToned(tone: OutcomeType | 'muted' | 'accent', line: string, options: PresentationOptions): void {
    if (tone === 'muted' || tone === 'accent') {
      const color = tone === 'muted' ? colors.gray : colors.cyan;
      this.consola.print(color(line), { ...options, level: 'INFO' });
      return;
    }
    const style = outcomeStyles[tone];
    this.consola.print(style.color(line), { ...options, level: style.level });
  }

  commandHeader(docs: CommandDocs, options: PresentationOptions = {}): void {
    this.consola.print(docs.summary, options);
    this.consola.print('', options);
    this.consola.print(renderExamplesSection(docs.examples, 5).join('\n'), options);
  }

  printValue(value: unknown, options: PresentationOptions = {}): void {
    this.consola.print(typeof value === 'string' ? value : inspect(value), { ...screenOnly, ...options });
  }
}
