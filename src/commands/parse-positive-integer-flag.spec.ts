import { ValidationError } from '../common/utils/errors';
import { parsePositiveIntegerFlag } from './parse-positive-integer-flag';

describe('parsePositiveIntegerFlag', () => {
  it('returns the number for a positive integer string', () => {
    expect(parsePositiveIntegerFlag('--concurrency', '2')).toBe(2);
  });

  it.each(['0', 'abc', '1.5', '-1', ''])('rejects %p with a ValidationError naming the flag', value => {
    const parse = () => parsePositiveIntegerFlag('--concurrency', value);

    expect(parse).toThrow(ValidationError);
    expect(parse).toThrow(`--concurrency must be a positive integer, got '${value}'`);
  });
});
