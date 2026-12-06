import { Injectable, Optional } from '@nestjs/common';
import { ConsolaService } from './consola.service';
import { colors } from './theme';

type ChatTone = 'cyan' | 'magenta' | 'plain';

@Injectable()
export class ChatPresenter {
  constructor(@Optional() private readonly consola: ConsolaService = new ConsolaService()) {}

  plain(message: string): void {
    this.consola.print(message);
  }

  blank(): void {
    this.consola.print('');
  }

  dim(message: string): void {
    this.consola.print(colors.dim(message));
  }

  muted(message: string): void {
    this.consola.print(colors.gray(message));
  }

  accent(message: string): void {
    this.consola.print(colors.cyan(message));
  }

  white(message: string): void {
    this.consola.print(colors.white(message));
  }

  success(message: string): void {
    this.consola.print(colors.green(message));
  }

  warning(message: string): void {
    this.consola.print(colors.yellow(message), { level: 'WARN' });
  }

  error(message: string): void {
    this.consola.print(colors.red(message), { level: 'ERROR' });
  }

  title(message: string, tone: ChatTone = 'plain'): void {
    const toned = tone === 'plain' ? message : colors[tone](message);
    this.consola.print(colors.bold(toned));
  }

  responseLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) return this.dim(line);
    if (trimmed.length > 0) return this.accent(line);
    this.plain(line);
  }

  tokenLine(label: string, count: number): void {
    this.dim(`${label}: ${count}`);
  }

  historyEntryHeader(role: 'user' | 'assistant', index: number, providerName: string): void {
    if (role === 'user') return this.accent(`💬 You [${index + 1}]:`);
    this.consola.print(colors.magenta(`🤖 ${providerName} [${index + 1}]:`));
  }

  verdict(approved: boolean, text: string): void {
    if (approved) return this.success(text);
    this.consola.print(colors.red(text));
  }

  sectionHeader(title: string, trailingBlank = false): void {
    this.consola.print(`\n${colors.bold(colors.cyan(title))}\n${colors.gray('─'.repeat(70))}${trailingBlank ? '\n' : ''}`);
  }

  sectionFooter(): void {
    this.consola.print(`\n${colors.gray('─'.repeat(70))}\n`);
  }
}
