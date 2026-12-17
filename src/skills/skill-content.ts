import * as path from 'path';
import { ConfigurationError } from '../common/errors/app.error';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { formatStageTag } from '../common/presentation/stage-tag';
import { readRuntimeAsset } from '../common/utils/runtime-assets';

export const TDD_SKILL_ID = 'test-driven-development';
const DEFAULT_SKILL_LOG_CONTEXT = 'skill';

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

const loadSkillSection = async (skillId: string): Promise<string> => {
  const content = await readSkillContent(skillId);
  if (content === null) {
    throw new ConfigurationError(
      `SKILL.md not found for skill "${skillId}". Searched: ${path.join(__dirname, 'content', skillId, 'SKILL.md')}`
    );
  }
  return `## Skill: ${skillId}\n${content.trimEnd()}`;
};

const loadOneSkill = async (
  skillId: string, backend: string | null, color: (text: string) => string
): Promise<string> => {
  const section = await loadSkillSection(skillId);
  new CliPresenter().printValue(color(`  ${formatStageTag(backend)}Skill('${skillId}') loaded`), { logToFile: false });
  appendToLogFile('INFO', `Skill('${skillId}') loaded`, backend ?? DEFAULT_SKILL_LOG_CONTEXT);
  return section;
};

export const splitSkillsByLoaded = (
  skillIds: string[], loadedSkillIds: string[],
): { toLoad: string[]; alreadyLoaded: string[] } => ({
  toLoad: skillIds.filter(id => !loadedSkillIds.includes(id)),
  alreadyLoaded: skillIds.filter(id => loadedSkillIds.includes(id)),
});

export const logSkippedSkill = (skillId: string, backend: string, color: (text: string) => string): void => {
  new CliPresenter().printValue(
    color(`  [${backend}] Skill('${skillId}') already loaded in session, skipping`),
    { logToFile: false },
  );
  appendToLogFile('INFO', `Skill('${skillId}') already loaded in session, skipping`, backend);
};

/** Builds a prompt fragment from bundled SKILL.md files. Throws ConfigurationError if any skill has no bundled file. */
export const buildSkillPromptFragment = async (
  skillIds: string[],
  backend: string | null,
  color: (text: string) => string,
): Promise<string> => {
  if (!skillIds.length) return '';
  const sections = await Promise.all(skillIds.map(id => loadOneSkill(id, backend, color)));
  return `\n\n${sections.join('\n\n')}`;
};

export const buildSkillPromptFragmentQuietly = async (skillIds: string[]): Promise<string> => {
  if (!skillIds.length) return '';
  const sections = await Promise.all(skillIds.map(loadSkillSection));
  return `\n\n${sections.join('\n\n')}`;
};

export const buildSkillReminder = (skillNames: string[] | undefined): string => {
  if (!skillNames?.length) return '';
  const quoted = skillNames.map(name => `\`${name}\``);
  const list = quoted.length === 1 ? quoted[0] : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
  return `\n\nFollow the loaded ${quoted.length === 1 ? 'skill' : 'skills'}: ${list}.`;
};
