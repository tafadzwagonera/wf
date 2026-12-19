import * as fs from 'node:fs';
import * as path from 'node:path';
import { planQualityRuleIds, type PlanQualityRuleId } from '../../common/utils/plan-quality-rule-ids';
import { knownSkills } from '../../skills/skill-registry';
import '../../skills';
import { buildPlanTestConventionsBlock, buildPlanVerificationBlock, planStepPrinciples } from './prompt-fragments';

type GuidanceLocation = { text: string; phrase: string };

const principles = (phrase: string): GuidanceLocation => ({ text: planStepPrinciples, phrase });

const guidanceByRule: Record<PlanQualityRuleId, GuidanceLocation> = {
  'needle-search-required': principles('needle-search-required'),
  'rename-target-required': principles('rename-target-required'),
  'test-call-assertion-required': principles('test-call-assertion-required'),
  'shell-unsafe-verification-command': principles('shell-unsafe-verification-command'),
  'impossible-early-exit': principles('impossible-early-exit'),
  'pre-implementation-observation': principles('pre-implementation-observation'),
  'existence-check-required': principles('existence-check-required'),
  'verification-inline-allowlist-drift': principles('verification-inline-allowlist-drift'),
  'terraform-fmt-scope': principles('terraform-fmt-scope'),
  'phase-ownership': principles('`stepIndices` are 0-based'),
  'phase-file-coverage': principles('each written path in exactly one phase'),
  'phase-size-cap': principles('phases[] of'),
  'plan-size-cap': principles('write at most'),
  'plan-size-ceiling': principles('say the source must be split'),
  'search-scope': principles('list every matching file in `affectedFiles`'),
  'search-scope-uninspected': principles('inspection is incomplete'),
  'verification-allowlist': { text: buildPlanVerificationBlock(true), phrase: 'Available test infrastructure' },
  'test-file-suffix': { text: buildPlanTestConventionsBlock(true), phrase: "match the repo's detected patterns" },
  'mock-cleanup-convention': { text: buildPlanTestConventionsBlock(true), phrase: "match the repo's detected patterns" },
  'mock-factory-prefix': { text: buildPlanTestConventionsBlock(true), phrase: "match the repo's detected patterns" },
};

const skillRules = [...knownSkills.values()].flatMap(skill =>
  (skill.getQualityRules?.() ?? []).map(rule => ({ skillId: skill.id, ruleId: rule.ruleId })));

const skillContent = (skillId: string): string =>
  fs.readFileSync(path.join(__dirname, '../../skills/content', skillId, 'SKILL.md'), 'utf8');

const skillRuleIds = skillRules.map(rule => rule.ruleId);

const ruleIdsNamedInQualityBlock = (): string[] =>
  [...planStepPrinciples.matchAll(/^ {5}- `([a-z]+(?:-[a-z]+)+)`(?: \(|:)/gm)].map(match => match[1]);

describe('plan-quality rules and the prompt that teaches them', () => {
  it.each(planQualityRuleIds)('teaches %s where the planner reads it', ruleId => {
    const { text, phrase } = guidanceByRule[ruleId];
    expect(text).toContain(phrase);
  });

  it('names only rules that plan-quality can emit', () => {
    const known = new Set<string>([...planQualityRuleIds, ...skillRuleIds]);
    const unknown = ruleIdsNamedInQualityBlock().filter(ruleId => !known.has(ruleId));
    expect(unknown).toEqual([]);
  });

  it('finds the skill rules it checks', () => {
    expect(skillRuleIds).toEqual(expect.arrayContaining(['no-placeholders', 'tdd-red-green-labels']));
  });

  it.each(skillRules.map(({ skillId, ruleId }) => [skillId, ruleId]))(
    'the %s skill teaches its own rule %s',
    (skillId, ruleId) => {
      expect(skillContent(skillId)).toContain(ruleId);
    },
  );

  it('finds the rule bullets it checks', () => {
    expect(ruleIdsNamedInQualityBlock()).toEqual(expect.arrayContaining(['needle-search-required', 'terraform-fmt-scope']));
  });
});
