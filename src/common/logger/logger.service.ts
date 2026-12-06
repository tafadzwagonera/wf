import { Injectable, LoggerService as NestLoggerService } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CliPresenter } from '../presentation/cli-presenter.service';
import { colors } from '../presentation/theme';
import { appendToLogFile } from './log-file-writer';

const stdoutOptions = { indent: 0, logToFile: false } as const;

const stderrOptions = { indent: 0, stream: 'stderr', logToFile: false } as const;

export enum LogLevel {
  ERROR = 0,
  WARN = 1,
  INFO = 2,
  DEBUG = 3,
}

@Injectable()
export class LoggerService implements NestLoggerService {
  private readonly logLevel: LogLevel;
  private readonly presenter = new CliPresenter();

  constructor(private readonly configService: ConfigService) {
    const levelStr = this.configService.get<string>('logging.level', 'info');
    this.logLevel = this.parseLogLevel(levelStr);
  }

  private parseLogLevel(level: string): LogLevel {
    const levels: Record<string, LogLevel> = {
      error: LogLevel.ERROR,
      warn: LogLevel.WARN,
      info: LogLevel.INFO,
      debug: LogLevel.DEBUG,
    };
    return levels[level.toLowerCase()] ?? LogLevel.INFO;
  }

  private writeToFile(level: string, message: string, context?: string): void {
    appendToLogFile(level, message, context);
  }

  log(message: any, context?: string) {
    if (this.logLevel >= LogLevel.INFO) {
      this.presenter.printValue(colors.white(String(message)), stdoutOptions);
      this.writeToFile('INFO', String(message), context);
    }
  }

  error(message: any, trace?: string, context?: string) {
    if (this.logLevel >= LogLevel.ERROR) {
      this.presenter.note('error', String(message), stderrOptions);
      if (trace) {
        this.presenter.progress(trace, stderrOptions);
      }
      this.writeToFile('ERROR', `${String(message)}${trace ? `\n${trace}` : ''}`, context);
    }
  }

  warn(message: any, context?: string) {
    if (this.logLevel >= LogLevel.WARN) {
      this.presenter.note('warning', String(message), stderrOptions);
      this.writeToFile('WARN', String(message), context);
    }
  }

  debug(message: any, context?: string) {
    if (this.logLevel >= LogLevel.DEBUG) {
      this.presenter.progress(String(message), stdoutOptions);
      this.writeToFile('DEBUG', String(message), context);
    }
  }

  verbose(message: any, context?: string) {
    this.debug(message, context);
  }

  success(message: string, context?: string) {
    if (this.logLevel >= LogLevel.INFO) {
      this.presenter.note('success', `✔ ${message}`, stdoutOptions);
      this.writeToFile('INFO', `✔ ${message}`, context);
    }
  }

  info(message: string, context?: string) {
    if (this.logLevel >= LogLevel.INFO) {
      this.presenter.note('info', `ℹ ${message}`, stdoutOptions);
      this.writeToFile('INFO', message, context);
    }
  }
}
