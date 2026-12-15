import { knownSkills } from './skill-registry';

import './test-driven-development.skill';

const expectedMessage = (stepNumber: number) =>
  `Step ${stepNumber} breaks the RED/GREEN labelling: write each spec-writing step as "RED: …" immediately followed by "GREEN: …" for the step that implements it, or add a verification.waivers entry with id "tdd-red-green-labels"`;

describe('test-driven-development skill: tdd-red-green-labels quality rule', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const getRule = () => {
    const rule = knownSkills
      .get('test-driven-development')
      ?.getQualityRules?.()
      .find(candidate => candidate.ruleId === 'tdd-red-green-labels');
    if (!rule) throw new Error('tdd-red-green-labels rule not found in test-driven-development skill');
    return rule;
  };

  const planWithSteps = (descriptions: string[]) => ({ steps: descriptions.map(description => ({ description })) });

  it('accepts a RED step immediately followed by a GREEN step', () => {
    const plan = planWithSteps(['RED: Add src/a.spec.ts asserting X', 'GREEN: Implement X in src/a.ts']);
    expect(getRule().validate(plan)).toEqual([]);
  });

  it('flags an unlabelled spec-writing step', () => {
    const plan = planWithSteps(['Add src/a.spec.ts asserting X']);
    expect(getRule().validate(plan)).toEqual([expectedMessage(1)]);
  });

  it('flags a RED step not followed by a GREEN step', () => {
    const plan = planWithSteps(['RED: Add src/a.spec.ts asserting X', 'Update docs/x.md']);
    expect(getRule().validate(plan)).toEqual([expectedMessage(1)]);
  });

  it('flags a GREEN step not preceded by a RED step', () => {
    const plan = planWithSteps(['Update docs/x.md', 'GREEN: Implement X in src/a.ts']);
    expect(getRule().validate(plan)).toEqual([expectedMessage(2)]);
  });

  it('leaves steps that touch no spec file unlabelled', () => {
    const plan = planWithSteps(['Update docs/skill-loading.md']);
    expect(getRule().validate(plan)).toEqual([]);
  });

  it('is suppressed by a waiver carrying its own id', () => {
    const plan = {
      ...planWithSteps(['Add src/a.spec.ts asserting X']),
      verification: { waivers: [{ id: 'tdd-red-green-labels', reason: 'x' }] },
    };
    expect(getRule().validate(plan)).toEqual([]);
  });

  it('treats lowercase labels as unlabelled', () => {
    const plan = planWithSteps(['red: Add src/a.spec.ts']);
    expect(getRule().validate(plan)).toEqual([expectedMessage(1)]);
  });

  it('leaves a docs step that only mentions a spec unlabelled', () => {
    const plan = planWithSteps(['Update docs/x.md to mention src/a.spec.ts']);
    expect(getRule().validate(plan)).toEqual([]);
  });

  it.each([
    ['a spec mentioned after another path', 'Add a note to docs/x.md about src/a.spec.ts', []],
    ['a spec mentioned after other words', 'Add tests for X that run alongside src/a.spec.ts', []],
    ['a spec path after descriptive words', 'Write a failing spec `src/a.spec.ts` asserting X', [expectedMessage(1)]],
  ])('flags a step only when the verb is directly followed by a spec path: %s', (_name, description, expected) => {
    expect(getRule().validate(planWithSteps([description]))).toEqual(expected);
  });

  it('treats a label without a colon as unlabelled', () => {
    const plan = planWithSteps(['RED Add src/a.spec.ts asserting X', 'GREEN: Implement X in src/a.ts']);
    expect(getRule().validate(plan)).toEqual([expectedMessage(1), expectedMessage(2)]);
  });

  it('flags a second GREEN step after one RED step', () => {
    const plan = planWithSteps([
      'RED: Add src/a.spec.ts asserting X',
      'GREEN: Implement X in src/a.ts',
      'GREEN: Wire X into src/b.ts',
    ]);
    expect(getRule().validate(plan)).toEqual([expectedMessage(3)]);
  });

  it('flags an unlabelled step that extends a spec', () => {
    const plan = planWithSteps(['Extend src/a.spec.ts with case Y']);
    expect(getRule().validate(plan)).toEqual([expectedMessage(1)]);
  });

  it.each([
    'Update src/a.spec.ts to assert Y',
    'Modify src/a.spec.ts to cover Y',
    'Change src/a.spec.ts to assert Y',
    'Edit src/a.spec.ts to cover Y',
    'Update the failing spec `src/b.spec.ts` to assert Y',
  ])('flags an unlabelled step that edits a spec: %s', description => {
    expect(getRule().validate(planWithSteps([description]))).toEqual([expectedMessage(1)]);
  });

  it('accepts a labelled step that updates a spec', () => {
    const plan = planWithSteps(['RED: Update src/a.spec.ts to assert Y', 'GREEN: Implement Y in src/a.ts']);
    expect(getRule().validate(plan)).toEqual([]);
  });
});
