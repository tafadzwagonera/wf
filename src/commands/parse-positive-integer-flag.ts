import { ValidationError } from '../common/utils/errors';

export const parsePositiveIntegerFlag = (flag: string, value: string): number => {
  if (!/^\d+$/.test(value) || Number(value) < 1) {
    throw new ValidationError(`${flag} must be a positive integer, got '${value}'`);
  }
  return Number(value);
};
