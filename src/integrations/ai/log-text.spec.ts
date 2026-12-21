import { truncateLogText, LOG_TEXT_MAX, LOG_AGENT_TEXT_MAX } from './log-text';

describe('truncateLogText', () => {
  describe('truncation behavior', () => {
    it('returns short text unchanged', () => {
      expect(truncateLogText('short', LOG_TEXT_MAX)).toBe('short');
    });

    it('returns text exactly at the max length unchanged', () => {
      const exactly80 = 'a'.repeat(80);
      expect(truncateLogText(exactly80, LOG_TEXT_MAX)).toBe(exactly80);
    });

    it('truncates text longer than max length', () => {
      const result = truncateLogText('a'.repeat(100), LOG_TEXT_MAX);
      expect(result).toBe('a'.repeat(77) + '...');
      expect(result.length).toBe(80);
    });
  });

  describe('newline and carriage return escaping', () => {
    it('replaces carriage return and newline with literal backslash-r and backslash-n', () => {
      const input = 'echo a\r\necho b';
      const result = truncateLogText(input, LOG_TEXT_MAX);
      expect(result).toBe('echo a\\r\\necho b');
      expect(result).not.toContain('\r');
      expect(result).not.toContain('\n');
      expect(result).toContain('\\r');
      expect(result).toContain('\\n');
    });

    it('escapes before cutting, so cut can land mid-escape sequence', () => {
      const input = 'a'.repeat(79) + '\n';
      const result = truncateLogText(input, LOG_TEXT_MAX);
      expect(result).toBe('a'.repeat(77) + '...');
      expect(result.length).toBe(80);
    });
  });

  describe('exported constants', () => {
    it('exports LOG_TEXT_MAX as 80', () => {
      expect(LOG_TEXT_MAX).toBe(80);
    });

    it('exports LOG_AGENT_TEXT_MAX as 120', () => {
      expect(LOG_AGENT_TEXT_MAX).toBe(120);
    });
  });
});
