import { buildWrittenPathSet } from './planned-paths';

describe('planned-paths', () => {
  describe('buildWrittenPathSet', () => {
    it('keeps distinct written paths and drops not-found entries', () => {
      const result = buildWrittenPathSet([
        { filePath: 'repo-a/src/a.ts', status: 'found' },
        'src/a.ts',
        { filePath: 'src/b.ts', status: 'not-found' },
        { filePath: 'src/c.ts', status: 'to-create' },
        { filePath: 'src/d.ts', status: 'to-delete' },
      ], ['repo-a']);

      expect(result).toEqual(new Set(['src/a.ts', 'src/c.ts', 'src/d.ts']));
    });

    it('returns an empty set when affectedFiles is undefined', () => {
      expect(buildWrittenPathSet(undefined, ['repo-a'])).toEqual(new Set());
    });
  });
});
