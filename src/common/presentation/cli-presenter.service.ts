import { Injectable, Optional } from '@nestjs/common';
import { inspect } from 'util';
import { ConsolaService } from './consola.service';
import type { PresentationOptions } from './consola.service';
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

@Injectable()
export class CliPresenter {
  constructor(@Optional() private readonly consola: ConsolaService = new ConsolaService()) {}

  stageHeader(stage: number, title: string, value: StageOptions | string = {}): void {
    const options = typeof value === 'string' ? { icon: value } : value;
    const icon = options.icon ?? stageIcons[stage];
    const prefix = icon ? icon + ' ' : '';
    this.consola.print(colors.bold(colors.yellow(`\n${prefix}STAGE ${stage}: ${title}`)), options);
  }

  separator(options: PresentationOptions = {}): void {
    this.consola.print(colors.gray('─'.repeat(70)), options);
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

  tagged(tag: string, level: OutcomeType, message: string, value: PresentationOptions | string = {}): void {
    const options = typeof value === 'string' ? { context: value } : value;
    const style = outcomeStyles[level];
    this.consola.print(style.color(`[${tag}] ${message}`), { ...options, level: style.level });
  }

  savedTo(label: string, path: string, options: PresentationOptions = {}): void {
    this.detail(label, path, options);
  }

  printValue(value: unknown, options: PresentationOptions = {}): void {
    this.consola.print(typeof value === 'string' ? value : inspect(value), options);
  }
}
