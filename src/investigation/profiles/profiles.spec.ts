import type { ResolutionHistory } from '../../common/types/agent.schema';
import { headlessPipelineInstruction, reviewScopeRule } from '../../integrations/ai/prompt-fragments';
import type { Claim, InvestigationProfile } from '../investigation.types';
import {
  callersBrief,
  claimBrief,
  earlierRoundsBrief,
  investigatorSystemPrompt,
  testsBrief,
} from './fixed-investigators';
import { implementProfile } from './implement.profile';
import { buildPlanProfile } from './plan.profile';
import { reviewProfile } from './review.profile';

const history: ResolutionHistory = {
  previousPlanPath: '/plans/prev-plan.json',
  previousDiffPath: '/diffs/prev.diff',
  repeatedIssues: [],
};
const claim: Claim = { id: 'C1', kind: 'risk', statement: 'it breaks callers', files: ['a.ts', 'b.ts'], steps: [2] };
const input = 'some input';
const forbidden = /severity|risk score|downgrade/i;

const profiles: [string, InvestigationProfile][] = [
  ['plan', buildPlanProfile({ action: 'fix', history })],
  ['review', reviewProfile],
  ['implement', implementProfile],
];

describe.each(profiles)('%s profile', (_name, profile) => {
  it('starts the identify prompt with the headless instruction', () => {
    expect(profile.identifySystemPrompt.startsWith(headlessPipelineInstruction)).toBe(true);
  });

  it('claim brief requires citations and embeds the claim', () => {
    const brief = profile.investigatorBrief(claim, input);
    expect(brief).toContain('file:line');
    expect(brief).toContain('exact quote');
    expect(brief).toContain('discarded');
    expect(brief).not.toMatch(forbidden);
    expect(brief).toContain(claim.statement);
    expect(brief).toContain('a.ts, b.ts');
  });
});

describe.each(profiles.filter(([, profile]) => profile.fixed.length > 0))('%s fixed investigators', (_name, profile) => {
  it('every fixed brief requires citations', () => {
    expect.hasAssertions();
    for (const fixed of profile.fixed) {
      const brief = fixed.brief(input);
      expect(brief).toContain('file:line');
      expect(brief).toContain('exact quote');
      expect(brief).toContain('discarded');
      expect(brief).not.toMatch(forbidden);
    }
  });
});

describe('brief text', () => {
  it.each([
    ['callersBrief', callersBrief('x'), 'and trace the call chains from user-reachable entry points'],
    ['testsBrief', testsBrief('x'), 'and the test conventions the new tests should follow'],
    [
      'claimBrief',
      claimBrief(claim, 'x'),
      'Every finding must cite file:line together with the exact quote of each cited line, copied after reading it.',
    ],
    ['claimBrief', claimBrief(claim, 'x'), 'Claims without a citation are discarded.'],
    [
      'earlierRoundsBrief',
      earlierRoundsBrief({ previousPlanPath: '/p', previousDiffPath: '/d' })('x'),
      'Work under investigation:',
    ],
  ])('%s keeps a sentence on one line', (_name, brief, sentence) => {
    expect(brief).toContain(sentence);
  });
});

describe('review profile', () => {
  it('includes the review scope rule', () => {
    expect(reviewProfile.identifySystemPrompt).toContain(reviewScopeRule);
  });

  it('has callers and test-coverage investigators', () => {
    expect(reviewProfile.fixed.map(fixed => fixed.id)).toEqual(['callers', 'test-coverage']);
  });
});

describe('plan profile', () => {
  it('appends earlier-rounds for a fix with history, naming both paths', () => {
    const { fixed } = buildPlanProfile({ action: 'fix', history });
    expect(fixed.map(entry => entry.id)).toEqual(['callers', 'tests', 'reuse', 'earlier-rounds']);
    const brief = fixed.at(-1)?.brief(input);
    expect(brief).toContain('/plans/prev-plan.json');
    expect(brief).toContain('/diffs/prev.diff');
  });

  it.each([
    ['a non-fix action', { action: 'feature', history }],
    ['a fix with no history paths', { action: 'fix', history: { repeatedIssues: [] } }],
  ])('omits earlier-rounds for %s', (_label, options) => {
    expect(buildPlanProfile(options).fixed.map(entry => entry.id)).toEqual(['callers', 'tests', 'reuse']);
  });
});

describe('investigatorSystemPrompt', () => {
  it('starts with the headless instruction', () => {
    expect(investigatorSystemPrompt.startsWith(headlessPipelineInstruction)).toBe(true);
  });

  it('ends with the JSON reply instruction naming verdict, summary and evidence', () => {
    const instruction = investigatorSystemPrompt.split('\n\n').at(-1) as string;
    expect(instruction).toContain('Reply with only a JSON object');
    for (const word of ['verdict', 'summary', 'evidence', 'confirmed', 'refuted', 'inconclusive']) {
      expect(instruction).toContain(word);
    }
  });

  it('does not ask the investigator for a claimId', () => {
    expect(investigatorSystemPrompt).not.toContain('claimId');
  });
});

describe('implement profile', () => {
  it('has no fixed investigators and asks for assumptions with step numbers', () => {
    expect(implementProfile.fixed).toEqual([]);
    expect(implementProfile.identifySystemPrompt).toContain('"assumption"');
    expect(implementProfile.identifySystemPrompt).toContain('step numbers');
  });
});
