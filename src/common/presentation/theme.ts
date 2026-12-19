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

export const COLOR_ENABLED = colors.red('x') !== 'x';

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

const supportsTrueColor = (): boolean => ['truecolor', '24bit'].includes(process.env.COLORTERM ?? '');

const supports256Colors = (): boolean => (process.env.TERM ?? '').endsWith('256color');

type DiffTheme = 'light' | 'dark';

type DiffKind = 'added' | 'removed';

const diffPalette: Record<DiffTheme, Record<DiffKind, { rgb: [number, number, number]; ansi256: number }>> = {
  light: {
    added: { rgb: [200, 240, 205], ansi256: 194 },
    removed: { rgb: [250, 205, 205], ansi256: 224 },
  },
  dark: {
    added: { rgb: [30, 80, 40], ansi256: 22 },
    removed: { rgb: [100, 30, 35], ansi256: 52 },
  },
};

const LIGHT_BACKGROUND_CODES = [7, 15];

const resolveDiffTheme = (): DiffTheme => {
  const configured = process.env.WF_DIFF_THEME;
  if (configured === 'light' || configured === 'dark') return configured;
  const background = Number(process.env.COLORFGBG?.split(';').at(-1));
  if (!process.env.COLORFGBG || Number.isNaN(background)) return 'dark';
  return LIGHT_BACKGROUND_CODES.includes(background) ? 'light' : 'dark';
};

const paintBackground = (kind: DiffKind, fallback: (text: string) => string) => (text: string): string => {
  if (!COLOR_ENABLED) return text;
  const { rgb, ansi256 } = diffPalette[resolveDiffTheme()][kind];
  if (supportsTrueColor()) return `\u001B[48;2;${rgb.join(';')}m${text}\u001B[49m`;
  if (supports256Colors()) return `\u001B[48;5;${ansi256}m${text}\u001B[49m`;
  return fallback(text);
};

export const diffBackgrounds = {
  added: paintBackground('added', text => colors.bgGreen(text)),
  removed: paintBackground('removed', text => colors.bgRed(text)),
};
