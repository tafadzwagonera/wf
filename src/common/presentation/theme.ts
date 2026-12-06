import chalk from 'chalk';
import { colors as consolaColors } from 'consola/utils';

const preserveLines = (color: (text: string | number) => string) => (value: string | number): string => {
  const text = String(value);
  const styled = color(text);
  const index = styled.indexOf(text);
  if (!text.includes('\n') || index < 0) return styled;
  const prefix = styled.slice(0, index);
  const suffix = styled.slice(index + text.length);
  return styled.replaceAll('\n', suffix + '\n' + prefix);
};

export const colors: typeof consolaColors = Object.fromEntries(
  Object.entries(consolaColors).map(([name, color]) => [
    name, ['0', 'false'].includes(process.env.FORCE_COLOR ?? '') ? String : preserveLines(color),
  ]),
) as typeof consolaColors;

export type OutcomeType = 'success' | 'warning' | 'skip' | 'error' | 'info';

export const outcomeStyles = {
  success: { icon: '✔', color: colors.green, level: 'INFO' },
  warning: { icon: '⚠', color: colors.yellow, level: 'WARN' },
  skip: { icon: '↷', color: colors.yellow, level: 'INFO' },
  error: { icon: '✖', color: colors.red, level: 'ERROR' },
  info: { icon: 'ℹ', color: colors.blue, level: 'INFO' },
} as const;

export const stageIcons: Record<number, string> = {
  1: '📋',
  2: '🤖',
  3: '🔧',
  4: '🔍',
  5: '💾',
};

export const provenanceColors = {
  'evidence-based': colors.green,
  'best-effort': colors.yellow,
  unavailable: colors.gray,
};

export const diffColors = {
  added: (text: string): string => chalk.hex('#2e7d32').dim(text),
  removed: (text: string): string => chalk.red.dim(text),
};
