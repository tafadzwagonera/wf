import type { PromptService } from '../common/presentation/prompt.service';
import { ConfigurationError, ValidationError } from '../common/errors/app.error';
import type { SkillDefinition, SkillQualityRule, SkillStage } from './skill.types';

export const knownSkills = new Map<string, SkillDefinition>();

export const registerSkill = (skill: SkillDefinition): void => {
  if (knownSkills.has(skill.id)) {
    throw new ValidationError(`Skill "${skill.id}" is already registered.`, { skillId: skill.id });
  }
  knownSkills.set(skill.id, skill);
};

const throwStageMismatchError = (id: string, skillStages: SkillStage[], requestedStage: SkillStage): never => {
  throw new ConfigurationError(
    `Skill "${id}" does not support the "${requestedStage}" stage (supports: ${skillStages.join(', ')}).`
  );
};

const throwUnknownSkillError = (id: string): never => {
  const available = Array.from(knownSkills.keys());
  const list = available.length > 0 ? available.join(', ') : '(none registered)';
  throw new ConfigurationError(`Unknown skill "${id}". Available skills: ${list}.`);
};

const resolveUnknownSkillInteractively = async (
  id: string, promptService: PromptService
): Promise<SkillDefinition | null> => {
  const skipChoice = 'Skip (no skill)';
  const correctedId = await promptService.select({
    message: `Unknown skill "${id}". Select a replacement or skip:`,
    choices: [...Array.from(knownSkills.keys()), skipChoice].map(skillId => ({ name: skillId, value: skillId })),
  });
  return correctedId === skipChoice ? null : knownSkills.get(correctedId) ?? null;
};

type ResolveSkillsOpts = { interactive: boolean; stage?: SkillStage; promptService: PromptService };

export const resolveSkills = async (ids: string[], opts: ResolveSkillsOpts): Promise<SkillDefinition[]> => {
  const resolved: SkillDefinition[] = [];
  for (const id of ids) {
    const known = knownSkills.get(id);
    if (known) {
      if (opts.stage && !known.stages.includes(opts.stage)) throwStageMismatchError(id, known.stages, opts.stage);
      resolved.push(known);
      continue;
    }
    if (!opts.interactive) throwUnknownSkillError(id);
    const corrected = await resolveUnknownSkillInteractively(id, opts.promptService);
    if (corrected) resolved.push(corrected);
  }
  return resolved;
};

export const collectQualityRules = (skills: SkillDefinition[]): SkillQualityRule[] =>
  skills.flatMap(skill => skill.getQualityRules?.() ?? []);
