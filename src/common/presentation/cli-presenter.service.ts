import { Injectable } from '@nestjs/common';
import chalk from 'chalk';
import { appendToLogFile } from '../logger/log-file-writer';

type OutcomeType = 'success' | 'warning' | 'skip' | 'error';

interface SummaryEntry {
  label: string;
  value: string;
}

const outcomeStyles: Record<OutcomeType, { icon: string; color: (message: string) => string; logLevel: string }> = {
  success: { icon: '✔', color: chalk.green, logLevel: 'INFO' },
  warning: { icon: '⚠', color: chalk.yellow, logLevel: 'WARN' },
  skip: { icon: '↷', color: chalk.yellow, logLevel: 'INFO' },
  error: { icon: '✖', color: chalk.red, logLevel: 'ERROR' },
};

const stageIcons: Record<number, string> = {
  1: '📋',
  2: '🤖',
  3: '🔧',
  4: '🔍',
  5: '💾',
};

const LOG_CONTEXT = 'presenter';

@Injectable()
export class CliPresenter {
  stageHeader(stage: number, title: string): void {
    const icon = stageIcons[stage];
    const header = `STAGE ${stage}: ${title}`;
    console.log(chalk.bold.yellow(`\n${icon ? `${icon} ` : ''}${header}`));
    appendToLogFile('INFO', header, LOG_CONTEXT);
  }

  separator(): void {
    console.log(chalk.gray('─'.repeat(70)));
  }

  progress(line: string): void {
    console.log(chalk.gray(line));
    appendToLogFile('INFO', line, LOG_CONTEXT);
  }

  outcome(type: OutcomeType, message: string): void {
    const style = outcomeStyles[type];
    const line = `${style.icon} ${message}`;
    console.log(style.color(line));
    appendToLogFile(style.logLevel, line, LOG_CONTEXT);
  }

  detail(label: string, value: string): void {
    console.log(chalk.bold(`  ${label}:`), chalk.cyan(value));
    appendToLogFile('INFO', `${label}: ${value}`, LOG_CONTEXT);
  }

  summaryBlock(entries: SummaryEntry[]): void {
    for (const entry of entries) {
      this.detail(entry.label, entry.value);
    }
  }
}
