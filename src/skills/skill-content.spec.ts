import * as path from 'path';
import {
  readSkillContent, buildSkillPromptFragment, buildSkillPromptFragmentQuietly, buildSkillReminder,
  fragmentIncludesSkill, logSkippedSkill, splitSkillsByLoaded, TDD_SKILL_ID,
} from './skill-content';
import { ConfigurationError } from '../common/errors/app.error';
import * as logFileWriter from '../common/logger/log-file-writer';

jest.mock('../common/utils/runtime-assets');

import { readRuntimeAsset } from '../common/utils/runtime-assets';

const mockReadAsset = readRuntimeAsset as jest.MockedFunction<typeof readRuntimeAsset>;

const bundledPath = (skillId: string) =>
  path.join(__dirname, 'content', skillId, 'SKILL.md');

const noopColor = (s: string) => s;

describe('readSkillContent', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns file content when SKILL.md is found at the bundled path', async () => {
    mockReadAsset.mockReturnValueOnce('# My Skill\nDo something.');

    const result = await readSkillContent('my-skill');
    expect(result).toBe('# My Skill\nDo something.');
    expect(mockReadAsset).toHaveBeenCalledWith('skills/my-skill/SKILL.md', bundledPath('my-skill'));
  });

  it('returns null when SKILL.md is not found at the bundled path', async () => {
    mockReadAsset.mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const result = await readSkillContent('missing-skill');
    expect(result).toBeNull();
  });
});

describe('buildSkillPromptFragment', () => {
  let mockAppendToLogFile: jest.SpyInstance;

  beforeEach(() => {
    mockAppendToLogFile = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

    const knownSkillIds = new Set(['my-skill', 'skill-a', 'skill-b']);
    mockReadAsset.mockImplementation((assetKey: string) => {
      const skillId = /^skills\/([^/]+)\/SKILL\.md$/.exec(assetKey)?.[1];
      if (skillId && knownSkillIds.has(skillId)) return '# Skill content';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns empty string when skillIds array is empty', async () => {
    const result = await buildSkillPromptFragment([], 'test-backend', noopColor);
    expect(result).toBe('');
  });

  it('concatenates SKILL.md content for multiple skills under headers', async () => {
    const result = await buildSkillPromptFragment(['skill-a', 'skill-b'], 'test-backend', noopColor);
    expect(result).toContain('## Skill: skill-a');
    expect(result).toContain('# Skill content');
    expect(result).toContain('## Skill: skill-b');
  });

  it('calls appendToLogFile once per successfully loaded skill', async () => {
    await buildSkillPromptFragment(['skill-a', 'skill-b'], 'test-backend', noopColor);

    expect(mockAppendToLogFile).toHaveBeenCalledTimes(2);
    expect(mockAppendToLogFile).toHaveBeenCalledWith('INFO', "Skill('skill-a') loaded", 'test-backend');
    expect(mockAppendToLogFile).toHaveBeenCalledWith('INFO', "Skill('skill-b') loaded", 'test-backend');
  });

  it('wraps the console log line in the provided color function', async () => {
    const mockColor = jest.fn((s: string) => s);

    await buildSkillPromptFragment(['skill-a'], 'test-backend', mockColor);

    expect(mockColor).toHaveBeenCalledWith("  [test-backend] Skill('skill-a') loaded");
  });

  it('omits the tag from the console line when no backend is given', async () => {
    const mockColor = jest.fn((s: string) => s);

    await buildSkillPromptFragment(['skill-a'], null, mockColor);

    expect(mockColor).toHaveBeenCalledWith("  Skill('skill-a') loaded");
  });

  it('throws ConfigurationError when a SKILL.md is missing', async () => {
    await expect(
      buildSkillPromptFragment(['missing-skill'], 'test-backend', noopColor)
    ).rejects.toThrow(ConfigurationError);
  });

  it('includes the skill ID in the ConfigurationError message', async () => {
    await expect(
      buildSkillPromptFragment(['my-missing-skill'], 'test-backend', noopColor)
    ).rejects.toThrow('my-missing-skill');
  });

  it('does not call appendToLogFile when a skill fails to load', async () => {
    await expect(
      buildSkillPromptFragment(['missing-skill'], 'test-backend', noopColor)
    ).rejects.toThrow(ConfigurationError);

    expect(mockAppendToLogFile).not.toHaveBeenCalled();
  });
});

describe('fragmentIncludesSkill', () => {
  it('returns true when a line is exactly the skill header', () => {
    expect(fragmentIncludesSkill(`\n\n## Skill: ${TDD_SKILL_ID}\n# body`, TDD_SKILL_ID)).toBe(true);
  });

  it('returns false for undefined and empty fragments', () => {
    expect(fragmentIncludesSkill(undefined, TDD_SKILL_ID)).toBe(false);
    expect(fragmentIncludesSkill('', TDD_SKILL_ID)).toBe(false);
  });

  it('returns false for another skill fragment', () => {
    expect(fragmentIncludesSkill('\n\n## Skill: coding-style\n# body', TDD_SKILL_ID)).toBe(false);
  });

  it('returns false when the id appears mid-line in prose', () => {
    expect(fragmentIncludesSkill(`see ## Skill: ${TDD_SKILL_ID} for details`, TDD_SKILL_ID)).toBe(false);
  });

  it('matches regex metacharacters in the id literally', () => {
    expect(fragmentIncludesSkill('## Skill: a.b', 'a.b')).toBe(true);
    expect(fragmentIncludesSkill('## Skill: axb', 'a.b')).toBe(false);
  });
});

describe('splitSkillsByLoaded', () => {
  it('separates skills already loaded in the session from skills still to load', () => {
    expect(splitSkillsByLoaded(['coding-style', 'test-driven-development'], ['test-driven-development', 'lint']))
      .toEqual({ toLoad: ['coding-style'], alreadyLoaded: ['test-driven-development'] });
  });

  it('keeps every skill to load when nothing is loaded yet', () => {
    expect(splitSkillsByLoaded(['coding-style', 'lint'], []))
      .toEqual({ toLoad: ['coding-style', 'lint'], alreadyLoaded: [] });
  });
});

describe('logSkippedSkill', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('prints and logs the skip line with the caller backend label and colour', () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const fileSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => {});

    logSkippedSkill('coding-style', 'claude-cli', text => `<${text}>`);

    expect(logSpy).toHaveBeenCalledWith("<  [claude-cli] Skill('coding-style') already loaded in session, skipping>");
    expect(fileSpy).toHaveBeenCalledWith(
      'INFO', "Skill('coding-style') already loaded in session, skipping", 'claude-cli'
    );
  });
});

describe('buildSkillPromptFragmentQuietly', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns the same fragment as buildSkillPromptFragment without printing or logging', async () => {
    mockReadAsset.mockReturnValue('# Body');
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const fileSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => {});
    const loud = await buildSkillPromptFragment(['a', 'b'], 'x', noopColor);
    logSpy.mockClear();
    fileSpy.mockClear();

    const quiet = await buildSkillPromptFragmentQuietly(['a', 'b']);

    expect(quiet).toBe(loud);
    expect(logSpy).not.toHaveBeenCalled();
    expect(fileSpy).not.toHaveBeenCalled();
  });

  it('returns an empty string for no skills', async () => {
    expect(await buildSkillPromptFragmentQuietly([])).toBe('');
  });

  it('throws ConfigurationError when a skill has no bundled file', async () => {
    mockReadAsset.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    await expect(buildSkillPromptFragmentQuietly(['missing'])).rejects.toThrow(ConfigurationError);
  });
});

describe('buildSkillReminder', () => {
  it.each([
    [undefined, ''],
    [[], ''],
    [['a'], '\n\nFollow the loaded skill: `a`.'],
    [['a', 'b'], '\n\nFollow the loaded skills: `a` and `b`.'],
    [['a', 'b', 'c'], '\n\nFollow the loaded skills: `a`, `b` and `c`.'],
  ])('renders %j as a single-line reminder', (skillNames, expected) => {
    expect(buildSkillReminder(skillNames)).toBe(expected);
  });
});
