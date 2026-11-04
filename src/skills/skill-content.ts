import * as path from 'path';
import { ConfigurationError } from '../common/errors/app.error';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { readRuntimeAsset } from '../common/utils/runtime-assets';

export const TDD_SKILL_ID = 'test-driven-development';

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const fragmentIncludesSkill = (fragment: string | undefined, skillId: string): boolean =>
  fragment !== undefined && new RegExp(`^## Skill: ${escapeRegExp(skillId)}$`, 'm').test(fragment);

/** Returns the raw SKILL.md content for the given skill, or null if the bundled file cannot be read. */
export const readSkillContent = async (skillId: string): Promise<string | null> => {
  try {
    return readRuntimeAsset(`skills/${skillId}/SKILL.md`, path.join(__dirname, 'content', skillId, 'SKILL.md'));
  } catch {
    return null;
  }
};

const loadOneSkill = async (skillId: string, backend: string, color: (text: string) => string): Promise<string> => {
  const content = await readSkillContent(skillId);
  if (content === null) {
    throw new ConfigurationError(
      `SKILL.md not found for skill "${skillId}". Searched: ${path.join(__dirname, 'content', skillId, 'SKILL.md')}`
    );
  }
  console.log(color(`  [${backend}] Skill('${skillId}') loaded`));
  appendToLogFile('INFO', `Skill('${skillId}') loaded`, backend);
  return `## Skill: ${skillId}\n${content.trimEnd()}`;
};

export const splitSkillsByLoaded = (
  skillIds: string[], loadedSkillIds: string[],
): { toLoad: string[]; alreadyLoaded: string[] } => ({
  toLoad: skillIds.filter(id => !loadedSkillIds.includes(id)),
  alreadyLoaded: skillIds.filter(id => loadedSkillIds.includes(id)),
});

export const logSkippedSkill = (skillId: string, backend: string, color: (text: string) => string): void => {
  console.log(color(`  [${backend}] Skill('${skillId}') already loaded in session, skipping`));
  appendToLogFile('INFO', `Skill('${skillId}') already loaded in session, skipping`, backend);
};

/** Builds a prompt fragment from bundled SKILL.md files. Throws ConfigurationError if any skill has no bundled file. */
export const buildSkillPromptFragment = async (
  skillIds: string[],
  backend: string,
  color: (text: string) => string,
): Promise<string> => {
  if (!skillIds.length) return '';
  const sections = await Promise.all(skillIds.map(id => loadOneSkill(id, backend, color)));
  return `\n\n${sections.join('\n\n')}`;
};
