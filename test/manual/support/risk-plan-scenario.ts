import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  buildPlanArtifactFilename,
  hashPlanArtifactSources,
  writePlanArtifactManifest,
} from '../../../src/common/utils/plan-artifact';
import {
  cleanupHarness, readPrompt, runImplement, setupImplementHarness,
  type ImplementHarness, type RunResult,
} from './implement-cli-harness';

const PLANNED_FILES = ['src/a.ts'];

export type RiskPlan
  = | { kind: 'json'; risks: unknown[] }
    | { kind: 'markdown'; riskLines: string[] };

export type RiskScenarioRun = { result: RunResult; log: string; brief: string; planText: string };

const readAgentLog = (harness: ImplementHarness): string => {
  const logDir = path.join(harness.homeDir, '.wf', 'logs');
  return fs.readdirSync(logDir).map(file => fs.readFileSync(path.join(logDir, file), 'utf-8')).join('\n');
};

const rewriteJsonPlanRisks = (harness: ImplementHarness, risks: unknown[]): string => {
  const plan = JSON.parse(fs.readFileSync(harness.planPath, 'utf-8'));
  delete plan.estimatedComplexity;
  plan.risks = risks;
  fs.writeFileSync(harness.planPath, JSON.stringify(plan, null, 2), 'utf-8');
  return harness.planPath;
};

const markdownSection = (heading: string, lines: string[]): string[] => [`## ${heading}`, '', ...lines, ''];

const buildMarkdownPlan = (repoName: string, riskLines: string[]): string => [
  '# Smoke plan',
  '',
  '**Action:** fix',
  '',
  ...markdownSection('Summary', ['smoke test plan']),
  ...markdownSection('Steps', ['1. step 1']),
  ...markdownSection('Files Affected', [`- ${repoName}/src/a.ts`]),
  ...markdownSection('Affected Repositories', [`- ${repoName}`]),
  ...markdownSection('Risks', riskLines.map(line => `- ${line}`)),
].join('\n');

const writeMarkdownPlan = (harness: ImplementHarness, riskLines: string[]): string => {
  const repoName = path.basename(harness.repoDir);
  const sourceName = 'markdown-risk-source';
  const hash = hashPlanArtifactSources([sourceName]);
  const planPath = path.join(
    harness.homeDir, '.wf', repoName, buildPlanArtifactFilename({ hash, action: 'fix', format: 'md' }),
  );
  fs.writeFileSync(planPath, buildMarkdownPlan(repoName, riskLines), 'utf-8');
  writePlanArtifactManifest({
    artifactPath: planPath, action: 'fix', createdAt: new Date().toISOString(),
    hash, format: 'md', sourceKind: 'custom', sourceName,
  });
  return planPath;
};

const writeRiskPlan = (harness: ImplementHarness, plan: RiskPlan): string =>
  plan.kind === 'json' ? rewriteJsonPlanRisks(harness, plan.risks) : writeMarkdownPlan(harness, plan.riskLines);

export const runRiskScenario = (prefix: string, plan: RiskPlan): RiskScenarioRun => {
  const harness = setupImplementHarness(prefix, 'intentFidelity', PLANNED_FILES);
  try {
    const planPath = writeRiskPlan(harness, plan);
    const result = runImplement({ ...harness, planPath }, 60_000);
    return {
      result,
      log: readAgentLog(harness),
      brief: readPrompt(harness, 1),
      planText: fs.readFileSync(planPath, 'utf-8'),
    };
  } finally {
    cleanupHarness(harness);
  }
};
