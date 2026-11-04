/**
 * Manual smoke test: a skill injected by the plan stage is not injected again by a resuming implement stage
 *
 * Verifies:
 *   1. The plan stage records the skills it injected on its stage record
 *   2. The implement stage resolves the plan stage's skills as the resume source's loaded skills
 *   3. Splitting the implement skills by those loaded skills leaves only the unseen skill to load
 *   4. Building the prompt fragment prints one "loaded" line per skill across both stages
 *   5. A fresh implement session (different provider) inherits no loaded skills
 *   6. The real ImplementerAgent drops the plan-loaded skill, keeps tddConfigured, and logs the skip line
 *
 * Run: nr test:manual load-skills-once-per-session.smoke.ts
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { AppModule } from '../../src/app.module';
import { ImplementerAgent } from '../../src/agents/implementer.agent';
import type { TicketArtifact } from '../../src/agents/interfaces';
import { SessionService } from '../../src/common/session/session.service';
import type { SessionState, StageConfigFingerprint } from '../../src/common/types/session.schema';
import { buildSkillPromptFragment, splitSkillsByLoaded } from '../../src/skills/skill-content';
import { createReporter } from './support/reporter';

const { counts, pass, fail } = createReporter();

const cliFingerprint: StageConfigFingerprint = { provider: 'anthropic', backend: 'cli' };
const openaiAgentFingerprint: StageConfigFingerprint = { provider: 'openai', backend: 'agent' };
const planSkills = ['test-driven-development'];
const implementSkills = ['test-driven-development', 'coding-style'];

const createSession = (): SessionState => ({
  sessionId: 'smoke-session',
  ticketKey: 'SMOKE-1',
  toStage: 'implement',
  action: null,
  sourceType: 'ticket',
  customPlanRef: null,
  sourceBranch: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  completedAt: null,
  stages: {},
});

const check = (label: string, condition: boolean, detail: string): void => {
  if (condition) pass(label);
  else fail(label, detail);
};

const captureLoadedLines = async (skillIds: string[]): Promise<string[]> => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.join(' '));
  };
  try {
    await buildSkillPromptFragment(skillIds, 'smoke', text => text);
  } finally {
    console.log = original;
  }
  return lines.filter(line => line.includes('loaded'));
};

async function planStage(service: SessionService): Promise<SessionState> {
  let session = createSession();
  session = await service.recordStageStart(session, 'plan', cliFingerprint, 'claude');
  session = await service.recordProviderSessionId(session, 'plan', 'plan-provider-session');
  session = await service.recordLoadedSkills(session, 'plan', planSkills);
  return service.recordStageComplete(session, 'plan', 'Plan complete');
}

const captureConsole = async <T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.join(' '));
  };
  try {
    return { result: await run(), lines };
  } finally {
    console.log = original;
  }
};

type ImplementerSkillParams = { skillNames?: string[]; tddConfigured?: boolean };
type SkillParamsResolver = {
  resolveSkillParams: (...args: unknown[]) => Promise<ImplementerSkillParams>;
};

const SKIP_LINE = "Skill('test-driven-development') already loaded in session, skipping";

const overrideImplementSkills = (configService: ConfigService): (() => void) => {
  const originalGet = configService.get.bind(configService);
  configService.get = ((key: string, ...rest: unknown[]) =>
    key === 'stages.implement.skills' ? implementSkills : (originalGet as (...a: unknown[]) => unknown)(key, ...rest)
  ) as typeof configService.get;
  return () => {
    configService.get = originalGet;
  };
};

const checkImplementerOutput = (result: ImplementerSkillParams, lines: string[]): void => {
  check(
    'ImplementerAgent drops the skill the plan loaded',
    result.skillNames?.join() === 'coding-style', String(result.skillNames)
  );
  check(
    'ImplementerAgent keeps the TDD tail configured',
    result.tddConfigured === true, String(result.tddConfigured)
  );
  const skipLines = lines.filter(line => line.includes(SKIP_LINE));
  check('implement stage logs the exact skip line once', skipLines.length === 1, JSON.stringify(lines));
};

const smokeTicket: TicketArtifact = {
  ticketKey: 'SMOKE-1', content: '# SMOKE-1', path: path.join(os.tmpdir(), 'SMOKE-1.md'),
};
const smokePlanPath = path.join(os.tmpdir(), 'SMOKE-1-plan.json');
const resumedImplementOptions = {
  trackerName: 'jira', silent: true, resumeProviderSessionId: 'plan-provider-session', loadedSkills: planSkills,
};

async function checkImplementerSkipsLoadedSkills(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const restoreConfig = overrideImplementSkills(app.get(ConfigService));
  try {
    const implementer = app.get<SkillParamsResolver>(ImplementerAgent);
    const { result, lines } = await captureConsole(
      () => implementer.resolveSkillParams(smokeTicket, resumedImplementOptions, smokePlanPath)
    );
    checkImplementerOutput(result, lines);
  } finally {
    restoreConfig();
    await app.close();
  }
}

const countLoadedLines = (lines: string[], skillId: string): number =>
  lines.filter(line => line.includes(`Skill('${skillId}') loaded`)).length;

async function checkLoadedLinesAcrossStages(toLoad: string[]): Promise<void> {
  const allLines = [...await captureLoadedLines(planSkills), ...await captureLoadedLines(toLoad)];
  for (const skillId of implementSkills) {
    const count = countLoadedLines(allLines, skillId);
    check(`${skillId} prints exactly one loaded line across both stages`, count === 1, `${count} lines`);
  }
}

const checkFreshSessionInheritsNothing = (service: SessionService, session: SessionState): void => {
  const freshSkills = service.getResumedLoadedSkills(session, 'implement', openaiAgentFingerprint);
  check('a fresh session inherits no loaded skills', freshSkills.length === 0, JSON.stringify(freshSkills));
};

const resolveResumedSkills = (service: SessionService, session: SessionState): string[] => {
  const resumedSkills = service.getResumedLoadedSkills(session, 'implement', cliFingerprint);
  check(
    'implement resolves the plan skills as already loaded',
    JSON.stringify(resumedSkills) === JSON.stringify(planSkills), JSON.stringify(resumedSkills)
  );
  return resumedSkills;
};

async function checkSessionSkills(service: SessionService): Promise<void> {
  const session = await planStage(service);
  const { loadedSkills } = session.stages.plan;
  check('plan stage records its injected skills', loadedSkills.join() === planSkills.join(), loadedSkills.join());

  const { toLoad, alreadyLoaded } = splitSkillsByLoaded(implementSkills, resolveResumedSkills(service, session));
  check(
    'implement skips the skill the plan loaded',
    alreadyLoaded.join() === 'test-driven-development', alreadyLoaded.join()
  );
  check('implement still loads the unseen skill', toLoad.join() === 'coding-style', toLoad.join());
  await checkLoadedLinesAcrossStages(toLoad);
  checkFreshSessionInheritsNothing(service, session);
}

async function main(): Promise<void> {
  console.log('Manual smoke: load each skill once per provider session\n');
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-skills-once-'));
  const service = new SessionService(new ConfigService());
  service.getSessionDir = () => sessionDir;
  try {
    await checkSessionSkills(service);
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
  await checkImplementerSkipsLoadedSkills();

  console.log(`\n${counts.passed} passed, ${counts.failed} failed`);
  if (counts.failed > 0) process.exit(1);
  console.log('\nManual smoke test passed: skills load once per provider session');
}

main().catch(error => {
  console.error(`\nManual smoke test failed: ${error.message}`);
  process.exit(1);
});
