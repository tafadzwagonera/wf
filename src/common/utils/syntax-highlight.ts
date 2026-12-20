import * as path from 'node:path';
import { DEFAULT_THEME, highlight, plain, supportsLanguage, type Theme } from 'cli-highlight';
import { appendToLogFile } from '../logger/log-file-writer';
import { COLOR_ENABLED, colors } from '../presentation/theme';

const LOG_CONTEXT = 'syntax-highlight';

const styledTokens: Partial<Record<keyof Theme, (text: string) => string>> = {
  default: colors.gray,
  keyword: colors.blue,
  literal: colors.blue,
  class: colors.blue,
  name: colors.blue,
  built_in: colors.cyan,
  attr: colors.cyan,
  type: text => colors.dim(colors.cyan(text)),
  number: colors.green,
  comment: colors.green,
  doctag: colors.green,
  addition: colors.green,
  regexp: colors.red,
  string: colors.red,
  deletion: colors.red,
  function: colors.yellow,
  meta: colors.gray,
  tag: colors.gray,
  emphasis: colors.italic,
  strong: colors.bold,
  link: colors.underline,
};

const perLine = (style: (text: string) => string) => (text: string): string =>
  text.split('\n').map(line => style(line)).join('\n');

const highlightTheme: Theme = Object.fromEntries(
  Object.keys(DEFAULT_THEME).map(key => [key, styledTokens[key] ? perLine(styledTokens[key]) : plain]),
);

const tryHighlight = (block: string, language: string, filePath: string): string | undefined => {
  try {
    return highlight(block, { language, ignoreIllegals: true, theme: highlightTheme });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendToLogFile('WARN', `syntax-highlight.failed file=${filePath} error=${message}`, LOG_CONTEXT);
    return undefined;
  }
};

export const highlightLines = (lines: string[], filePath: string | undefined): string[] => {
  if (!COLOR_ENABLED || filePath === undefined || lines.length === 0) return lines;
  const language = path.extname(filePath).slice(1);
  if (!supportsLanguage(language)) return lines;
  const highlighted = tryHighlight(lines.join('\n'), language, filePath)?.split('\n');
  return highlighted?.length === lines.length ? highlighted : lines;
};
