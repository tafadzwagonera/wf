import { Injectable } from '@nestjs/common';
import type { z } from 'zod';

import { appendToLogFile } from '../common/logger/log-file-writer';
import { assertValidConcurrencyLimit, mapWithConcurrency } from '../common/utils/map-with-concurrency';
import { formatZodError } from '../common/utils/zod-error.util';
import { parseJsonResponse } from '../integrations/ai/ai.service';
import { resolveInvestigatorModel } from '../integrations/ai/evidence-investigator';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { CLI_BACKEND_CONCURRENCY, INVESTIGATION_CONCURRENCY, MAX_CLAIMS } from './investigation.defaults';
import {
  identifyReplySchema,
  identifyStructuredSchema,
  investigatorReplySchema,
  investigatorReplyStructuredSchema,
} from './investigation.schema';
import type {
  Claim,
  IdentifyOptions,
  InvestigateOptions,
  InvestigationReport,
  InvestigationRun,
  InvestigationStage,
  RunInvestigationOptions,
} from './investigation.types';
import { investigatorSystemPrompt } from './profiles/fixed-investigators';
import { verifyReportEvidence } from './verify-report-evidence';

type ChatTurnParams = Parameters<StageAgentService['chatTurn']>[0];
type InvestigatorTask = { id: string; claimId: string; brief: string };

const UNPARSABLE_REPORT_SUMMARY = 'investigator returned an unparsable report';

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const inconclusiveReport = (task: InvestigatorTask, summary: string): InvestigationReport => ({
  id: task.id,
  claimId: task.claimId,
  verdict: 'inconclusive',
  summary,
  evidence: [],
});

const rekeyClaims = (claims: Claim[]): Claim[] =>
  claims.slice(0, MAX_CLAIMS).map((claim, index) => ({ ...claim, id: `C${index + 1}` }));

const buildTargetParams = ({
  target,
  turnTimeouts,
}: Pick<IdentifyOptions, 'target' | 'turnTimeouts'>): Partial<ChatTurnParams> => ({
  ...(target.providerOverride && { providerOverride: target.providerOverride }),
  ...(target.modelOverride && { modelOverride: target.modelOverride }),
  backendOverride: target.backend,
  ...(turnTimeouts && { turnTimeouts }),
});

const resolveLimit = ({ target, concurrency }: Pick<InvestigateOptions, 'target' | 'concurrency'>): number =>
  concurrency ?? (target.backend === 'cli' ? CLI_BACKEND_CONCURRENCY : INVESTIGATION_CONCURRENCY);

const buildIdentifyParams = (opts: IdentifyOptions): ChatTurnParams => ({
  stage: opts.profile.stage,
  systemPrompt: opts.profile.identifySystemPrompt,
  userMessage: opts.profile.describeInput(opts.input),
  repoDir: opts.repoDir,
  structuredOutput: { name: 'investigation_claims', schema: identifyStructuredSchema },
  responseValidator: { label: 'investigation_claims', parse: value => identifyReplySchema.parse(value) },
  ...buildTargetParams(opts),
});

const buildInvestigatorParams = (
  opts: IdentifyOptions,
  { task, modelOverride }: { task: InvestigatorTask; modelOverride: string },
): ChatTurnParams => ({
  stage: opts.profile.stage,
  systemPrompt: investigatorSystemPrompt,
  userMessage: task.brief,
  repoDir: opts.repoDir,
  structuredOutput: { name: 'investigation_report', schema: investigatorReplyStructuredSchema },
  responseValidator: { label: 'investigation_report', parse: value => investigatorReplySchema.parse(value) },
  ...buildTargetParams({
    target: { backend: opts.target.backend, modelOverride },
    turnTimeouts: opts.turnTimeouts,
  }),
});

const buildClaimTasks = ({ claims, profile, input }: InvestigateOptions): InvestigatorTask[] =>
  claims.map((claim, index) => ({
    id: `R${index + 1}`,
    claimId: claim.id,
    brief: profile.investigatorBrief(claim, input),
  }));

const buildFixedTasks = ({ profile, input }: IdentifyOptions): InvestigatorTask[] =>
  profile.fixed.map((fixed, index) => ({
    id: `F${index + 1}`,
    claimId: fixed.id,
    brief: fixed.brief(input),
  }));

const numberFixedReports = (fixedReports: InvestigationReport[], claimCount: number): InvestigationReport[] =>
  fixedReports.map((report, index) => ({ ...report, id: `R${claimCount + index + 1}` }));

const logReport = ({ report, rawReport, logContext }: {
  report: InvestigationReport;
  rawReport: InvestigationReport;
  logContext: string;
}): void => {
  const dropped = rawReport.evidence.length - report.evidence.length;
  const detail = `id=${report.id} claim=${report.claimId} verdict=${report.verdict}`;
  appendToLogFile('INFO', `investigation.report ${detail} evidence=${report.evidence.length} dropped=${dropped}`, logContext);
};

const logReports = ({ reports, rawReports, logContext }: {
  reports: InvestigationReport[];
  rawReports: InvestigationReport[];
  logContext: string;
}): void => {
  for (const [index, report] of reports.entries()) logReport({ report, rawReport: rawReports[index], logContext });
};

const logUnparsableReport = ({ task, chars, error, logContext }: {
  task: InvestigatorTask;
  chars: number;
  error: string;
  logContext: string;
}): void => {
  appendToLogFile('WARN', `investigation.report.unparsable id=${task.id} chars=${chars} error=${error}`, logContext);
};

@Injectable()
export class InvestigationService {
  constructor(private readonly stageAgentService: StageAgentService) {}

  async identify(opts: IdentifyOptions): Promise<Claim[]> {
    const { logContext, profile } = opts;
    appendToLogFile('INFO', `investigation.identify.start stage=${profile.stage}`, logContext);
    try {
      const result = await this.stageAgentService.chatTurn(buildIdentifyParams(opts));
      const claims = rekeyClaims(identifyReplySchema.parse(parseJsonResponse(result.content)).claims);
      appendToLogFile('INFO', `investigation.identify.done claims=${claims.length}`, logContext);
      return claims;
    } catch (error) {
      appendToLogFile('ERROR', `investigation.identify.failed error=${errorMessage(error)}`, logContext);
      return [];
    }
  }

  async investigate(opts: InvestigateOptions): Promise<InvestigationReport[]> {
    const { logContext, repoDir, profile } = opts;
    const tasks = buildClaimTasks(opts);
    const limit = resolveLimit(opts);
    const modelOverride = this.resolveInvestigatorModelForStage(profile.stage);
    const fixedReports = opts.fixedReports ?? (await this.investigateFixed(opts));
    const taskCount = tasks.length + fixedReports.length;
    appendToLogFile('INFO', `investigation.investigate.start tasks=${taskCount} limit=${limit}`, logContext);
    const claimReports = await mapWithConcurrency(tasks, limit, task => this.runTask(opts, { task, modelOverride }));
    const rawReports = [...claimReports, ...numberFixedReports(fixedReports, opts.claims.length)];
    const reports = verifyReportEvidence({ reports: rawReports, repoDir, logContext });
    logReports({ reports, rawReports, logContext });
    appendToLogFile('INFO', `investigation.investigate.done reports=${reports.length}`, logContext);
    return reports;
  }

  async run(opts: RunInvestigationOptions): Promise<InvestigationRun> {
    assertValidConcurrencyLimit(resolveLimit(opts));
    const [claims, fixedReports] = await Promise.all([this.identify(opts), this.investigateFixed(opts)]);
    if (opts.profile.stage === 'implement' && claims.length === 0) return { claims: [], reports: [] };
    return { claims, reports: await this.investigate({ ...opts, claims, fixedReports }) };
  }

  private async investigateFixed(opts: RunInvestigationOptions): Promise<InvestigationReport[]> {
    const tasks = buildFixedTasks(opts);
    if (tasks.length === 0) return [];
    const limit = resolveLimit(opts);
    const modelOverride = this.resolveInvestigatorModelForStage(opts.profile.stage);
    appendToLogFile('INFO', `investigation.fixed.start tasks=${tasks.length} limit=${limit}`, opts.logContext);
    return mapWithConcurrency(tasks, limit, task => this.runTask(opts, { task, modelOverride }));
  }

  private resolveInvestigatorModelForStage(stage: InvestigationStage): string {
    return resolveInvestigatorModel(this.stageAgentService.resolveTargetForStage(stage).provider);
  }

  private async runTask(
    opts: IdentifyOptions,
    { task, modelOverride }: { task: InvestigatorTask; modelOverride: string },
  ): Promise<InvestigationReport> {
    try {
      const result = await this.stageAgentService.chatTurn(buildInvestigatorParams(opts, { task, modelOverride }));
      return this.toReport({ task, content: result.content, logContext: opts.logContext });
    } catch (error) {
      appendToLogFile('ERROR', `investigation.report.failed id=${task.id} error=${errorMessage(error)}`, opts.logContext);
      return inconclusiveReport(task, `investigator failed: ${errorMessage(error)}`);
    }
  }

  private toReport({ task, content, logContext }: {
    task: InvestigatorTask;
    content: string;
    logContext: string;
  }): InvestigationReport {
    const parsed = this.parseReport(content);
    if ('error' in parsed) {
      logUnparsableReport({ task, chars: content.length, error: parsed.error, logContext });
      return inconclusiveReport(task, UNPARSABLE_REPORT_SUMMARY);
    }
    return { ...parsed.reply, id: task.id, claimId: task.claimId };
  }

  private parseReport(content: string): { reply: z.infer<typeof investigatorReplySchema> } | { error: string } {
    let json: unknown;
    try {
      json = parseJsonResponse(content);
    } catch (error) {
      return { error: errorMessage(error) };
    }
    const parsed = investigatorReplySchema.safeParse(json);
    return parsed.success ? { reply: parsed.data } : { error: formatZodError(parsed.error) };
  }
}
