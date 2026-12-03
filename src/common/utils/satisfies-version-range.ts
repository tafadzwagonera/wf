type Triple = [number, number, number, string];

interface ParsedVersion {
  triple: Triple;
  specified: number;
}

const wildcardPattern = /^[xX*]$/;

const parseVersion = (raw: string): ParsedVersion | null => {
  const [core, ...preParts] = raw.replace(/^v/i, '').split('+')[0].split('-');
  const pre = preParts.join('-');
  const segments = core.split('.');
  const numbers: number[] = [];
  for (const segment of segments.slice(0, 3)) {
    if (wildcardPattern.test(segment) || segment === '') break;
    const value = Number.parseInt(segment, 10);
    if (Number.isNaN(value)) return null;
    numbers.push(value);
  }
  const [major = 0, minor = 0, patch = 0] = numbers;
  return { triple: [major, minor, patch, pre], specified: numbers.length };
};

const comparePrerelease = (a: string, b: string): number => {
  if (a === b) return 0;
  if (a === '') return 1;
  if (b === '') return -1;
  const left = a.split('.');
  const right = b.split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const result = compareIdentifier(left[i], right[i]);
    if (result !== 0) return result;
  }
  return 0;
};

const compareIdentifier = (a: string | undefined, b: string | undefined): number => {
  if (a === undefined) return -1;
  if (b === undefined) return 1;
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) return Number(a) - Number(b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return a < b ? -1 : Number(a > b);
};

const compare = (a: Triple, b: Triple): number =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || comparePrerelease(a[3], b[3]);

const bump = ({ triple, specified }: ParsedVersion): Triple => {
  if (specified <= 1) return [triple[0] + 1, 0, 0, ''];
  if (specified === 2) return [triple[0], triple[1] + 1, 0, ''];
  return [triple[0], triple[1], triple[2] + 1, ''];
};

const caretUpper = ({ triple, specified }: ParsedVersion): Triple => {
  if (triple[0] > 0 || specified <= 1) return [triple[0] + 1, 0, 0, ''];
  if (triple[1] > 0 || specified === 2) return [0, triple[1] + 1, 0, ''];
  return [0, 0, triple[2] + 1, ''];
};

const tildeUpper = ({ triple, specified }: ParsedVersion): Triple =>
  specified >= 2 ? [triple[0], triple[1] + 1, 0, ''] : [triple[0] + 1, 0, 0, ''];

const inRange = (version: Triple, lower: Triple, upper: Triple): boolean =>
  compare(version, lower) >= 0 && compare(version, upper) < 0;

const matchesBound = (version: Triple, operator: string, parsed: ParsedVersion): boolean => {
  const { triple, specified } = parsed;
  switch (operator) {
    case '>=': return compare(version, triple) >= 0;
    case '>': return specified === 3 ? compare(version, triple) > 0 : compare(version, bump(parsed)) >= 0;
    case '<': return compare(version, triple) < 0;
    case '<=': return specified === 3 ? compare(version, triple) <= 0 : compare(version, bump(parsed)) < 0;
    case '^': return inRange(version, triple, caretUpper(parsed));
    case '~': return inRange(version, triple, tildeUpper(parsed));
    default: return specified === 3 ? compare(version, triple) === 0 : inRange(version, triple, bump(parsed));
  }
};

const matchesComparator = (version: Triple, comparator: string): boolean => {
  const match = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(comparator);
  const parsed = parseVersion(match?.[2] ?? '');
  if (!parsed) return false;
  return parsed.specified === 0 || matchesBound(version, match?.[1] ?? '', parsed);
};

const comparatorVersion = (comparator: string): ParsedVersion | null =>
  parseVersion(comparator.replace(/^(?:>=|<=|>|<|=|\^|~)/, ''));

const admitsPrerelease = (version: Triple, comparators: string[]): boolean =>
  version[3] === ''
  || comparators.some(comparator => {
    const bound = comparatorVersion(comparator);
    return bound !== null && bound.triple[3] !== '' && compare(bound.triple, [...version.slice(0, 3), bound.triple[3]] as Triple) === 0;
  });

/**
 * Check whether at least one comparator in a range can be parsed as a version.
 *
 * @param range - Range such as `>=18 <23`, `22.1.0 || 24` or an alias such as `iron`
 * @returns True when some comparator parses; false for aliases and empty ranges
 */
export const isParseableRange = (range: string): boolean =>
  range.split(/\|\||\s+/).some(comparator => {
    const parsed = comparatorVersion(comparator);
    return parsed !== null && parsed.specified > 0;
  });

/**
 * Check whether a version satisfies a small subset of npm semver ranges.
 *
 * @param version - Concrete version such as `v22.23.4`
 * @param range - Range such as `>=18 <23`, `^22`, `10.x`, `22.1.0 || 24`
 * @returns True when satisfied; false when not satisfied or either side is unparseable
 */
export const satisfiesVersionRange = (version: string, range: string): boolean => {
  const parsedVersion = parseVersion(version);
  if (!parsedVersion) return false;
  const normalizedRange = range.replaceAll(/(\S+)\s+-\s+(\S+)/g, '>=$1 <=$2');
  return normalizedRange.split('||').some(set => {
    const comparators = set.replaceAll(/(>=|<=|>|<|=)\s+/g, '$1').trim().split(/\s+/).filter(Boolean);
    return comparators.length > 0
      && comparators.every(c => matchesComparator(parsedVersion.triple, c))
      && admitsPrerelease(parsedVersion.triple, comparators);
  });
};
