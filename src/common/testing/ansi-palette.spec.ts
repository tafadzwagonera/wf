import { createAnsiPalette } from './ansi-palette';

describe('createAnsiPalette', () => {
  it('wraps text in the open and close codes of one colour', () => {
    expect(createAnsiPalette(true).yellow('x')).toBe('\u001b[33mx\u001b[39m');
  });

  it.each([
    ['gray', '\u001b[90mx\u001b[39m'],
    ['bold', '\u001b[1mx\u001b[22m'],
    ['dim', '\u001b[2mx\u001b[22m'],
    ['red', '\u001b[31mx\u001b[39m'],
    ['green', '\u001b[32mx\u001b[39m'],
    ['blue', '\u001b[34mx\u001b[39m'],
    ['magenta', '\u001b[35mx\u001b[39m'],
    ['cyan', '\u001b[36mx\u001b[39m'],
    ['white', '\u001b[37mx\u001b[39m'],
  ] as const)('writes the standard codes for %s', (name, expected) => {
    expect(createAnsiPalette(true)[name]('x')).toBe(expected);
  });

  it('nests one style inside another like a chained call', () => {
    const palette = createAnsiPalette(true);

    expect(palette.bold(palette.yellow('x'))).toBe('\u001b[1m\u001b[33mx\u001b[39m\u001b[22m');
  });

  it('closes the colour before each line break and reopens it after', () => {
    const palette = createAnsiPalette(true);

    expect(palette.bold(palette.cyan('a\nb'))).toBe(
      '\u001b[1m\u001b[36ma\u001b[39m\u001b[22m\n\u001b[1m\u001b[36mb\u001b[39m\u001b[22m',
    );
  });

  it('keeps the outer colour going after a nested close code', () => {
    const palette = createAnsiPalette(true);

    expect(palette.red(`a${palette.green('b')}c`)).toBe('\u001b[31ma\u001b[32mb\u001b[31mc\u001b[39m');
  });

  it('returns text unchanged when disabled', () => {
    const palette = createAnsiPalette(false);

    expect(palette.bold(palette.yellow('x\ny'))).toBe('x\ny');
  });
});
