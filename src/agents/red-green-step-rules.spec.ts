import { redGreenStepRules } from './red-green-step-rules';

describe('redGreenStepRules', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns no rules for unlabelled steps', () => {
    expect(redGreenStepRules([{ index: 1, text: 'Update docs' }])).toEqual([]);
  });

  it('returns no rules for a label without a colon', () => {
    expect(redGreenStepRules([{ index: 1, text: 'RED step for X' }])).toEqual([]);
  });

  it.each([
    [
      'a RED and a GREEN step',
      [
        { index: 1, text: 'RED: Add src/a.spec.ts asserting X' },
        { index: 2, text: 'GREEN: Implement X in src/a.ts' },
      ],
    ],
    ['a GREEN step listed without its RED step', [{ index: 2, text: 'GREEN: Implement X in src/a.ts' }]],
  ])('returns a blank separator, the heading and three rules for %s', (_name, steps) => {
    const rules = redGreenStepRules(steps);
    expect(rules).toHaveLength(5);
    expect(rules[0]).toEqual('');
    expect(rules[1]).toEqual('## Red/green rules');
    expect(rules[2]).toContain('RED:');
    expect(rules[2]).toContain('adds or changes the spec');
    expect(rules[4]).toContain('Never mark a step not-done only because no failing run is shown');

    const greenRule = rules.find(rule => rule.startsWith('- A step starting with GREEN:'));
    expect(greenRule).toContain('production change is in the diff');
    expect(greenRule).toContain(
      'Its RED step is the step with the previous [Plan step N] tag, if that step starts with RED:.',
    );
    expect(rules.join('\n')).not.toContain('one below');
    expect(greenRule).toContain('partially-done');
    expect(greenRule).toContain('mark the GREEN step partially-done with missing "RED step N adds no spec to the diff"');
    expect(greenRule).toContain('is not-done (no spec for the requirement is in the diff at all)');
    expect(greenRule).toContain('When that RED step is partially-done or done, judge the GREEN step by its production change alone');
    expect(greenRule).toContain('partially-done RED steps do not cascade');
    expect(greenRule).not.toContain('is not done');
    expect(greenRule).toContain('judge the GREEN step by its production change alone');
    expect(greenRule).toContain('Ignore any other RED step');
    expect(greenRule).not.toContain('listed just before');
    expect(rules.join('\n')).not.toContain('N-1');
  });
});
