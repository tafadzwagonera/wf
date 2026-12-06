type Style = (text: string) => string;

const styleCodes = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  blue: [34, 39],
  magenta: [35, 39],
  cyan: [36, 39],
  white: [37, 39],
  gray: [90, 39],
} as const;

export type AnsiPalette = Record<keyof typeof styleCodes, Style>;

const createStyle = (enabled: boolean, [open, close]: readonly [number, number]): Style => {
  if (!enabled) return text => text;
  const openCode = `\u001B[${open}m`;
  const closeCode = `\u001B[${close}m`;
  return text => {
    if (text === '') return text;
    const restyled = text.replaceAll(closeCode, openCode).replaceAll('\n', `${closeCode}\n${openCode}`);
    return openCode + restyled + closeCode;
  };
};

export const createAnsiPalette = (enabled: boolean): AnsiPalette =>
  Object.fromEntries(
    Object.entries(styleCodes).map(([name, codes]) => [name, createStyle(enabled, codes)]),
  ) as AnsiPalette;
