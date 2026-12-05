import { Injectable } from '@nestjs/common';
import { createConsola } from 'consola';
import { stripAnsi } from 'consola/utils';
import { appendToLogFile } from '../logger/log-file-writer';

export interface PresentationOptions {
  level?: 'INFO' | 'WARN' | 'ERROR';
  context?: string;
  silent?: boolean;
}

@Injectable()
export class ConsolaService {
  private readonly consola = createConsola({
    level: 5,
    throttle: 0,
    reporters: [{
      log: entry => {
        const message = String(entry.args[0] ?? '');
        console.log(message);
        const level = typeof entry.presentationLevel === 'string' ? entry.presentationLevel : 'INFO';
        const context = typeof entry.presentationContext === 'string' ? entry.presentationContext : 'presenter';
        for (const line of stripAnsi(message).split('\n')) appendToLogFile(level, line, context);
      },
    }],
  });

  print(message: string, options: PresentationOptions = {}): void {
    if (options.silent) return;
    this.consola.log({
      args: [message],
      presentationLevel: options.level ?? 'INFO',
      presentationContext: options.context ?? 'presenter',
    });
  }
}
