import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { Test } from '@nestjs/testing';

import { ValidationError } from '../common/errors/app.error';
import * as logFileWriter from '../common/logger/log-file-writer';
import { resolveInvestigatorModel } from '../integrations/ai/evidence-investigator';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { INVESTIGATION_CONCURRENCY, MAX_CLAIMS } from './investigation.defaults';
import { identifyStructuredSchema, investigatorReplyStructuredSchema } from './investigation.schema';
import { InvestigationService } from './investigation.service';
import type { Claim, InvestigationProfile, InvestigationTarget } from './investigation.types';
import { implementProfile } from './profiles/implement.profile';
import { reviewProfile } from './profiles/review.profile';
import { buildPlanProfile } from './profiles/plan.profile';

const createClaim = (id: string): Claim => ({
  id,
  kind: 'risk',
  statement: `statement ${id}`,
  files: ['a.ts'],
  steps: [],
});
const createReport = (overrides: object = {}) => ({
  id: 'x',
  claimId: 'x',
  verdict: 'confirmed',
  summary: 'sum',
  evidence: [{ file: 'a.ts', line: 2, quote: 'const two = 2;' }],
  ...overrides,
});
const reply = (content: unknown) => ({ content: JSON.stringify(content), session: { provider: 'anthropic' } });

const profile: InvestigationProfile = {
  stage: 'plan',
  identifySystemPrompt: 'identify prompt',
  describeInput: input => `described ${input}`,
  fixed: [
    { id: 'callers', brief: input => `callers ${input}` },
    { id: 'tests', brief: input => `tests ${input}` },
  ],
  investigatorBrief: (claim, input) => `claim ${claim.id} ${input}`,
};
const target: InvestigationTarget = { backend: 'agent' };

describe('InvestigationService', () => {
  let service: InvestigationService;
  let repoDir: string;
  const mockChatTurn = jest.fn();
  const mockResolveTargetForStage = jest.fn();
  let logSpy: jest.SpyInstance;

  const base = () => ({ profile, input: 'in', target, repoDir, logContext: 'ctx' });

  beforeEach(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'investigation-'));
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'const one = 1;\nconst two = 2;\nconst three = 3;\n');
    logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    mockChatTurn.mockReset();
    mockResolveTargetForStage.mockReset().mockReturnValue({ provider: 'anthropic', model: 'x' });
    const moduleRef = await Test.createTestingModule({
      providers: [
        InvestigationService,
        {
          provide: StageAgentService,
          useValue: { chatTurn: mockChatTurn, resolveTargetForStage: mockResolveTargetForStage },
        },
      ],
    }).compile();
    service = moduleRef.get(InvestigationService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  describe('identify', () => {
    it('rejects a provider override without a model override at compile time', () => {
      // @ts-expect-error a provider override must come with a model override
      const invalid: InvestigationTarget = { backend: 'agent', providerOverride: 'openai' };
      expect(invalid.providerOverride).toBe('openai');
    });

    it('sends the profile prompt and input with a structured-output contract and no edits', async () => {
      mockChatTurn.mockResolvedValue(reply({ claims: [createClaim('C1')] }));
      const claims = await service.identify({ ...base(), turnTimeouts: { wallClockMs: 5, inactivityMs: 3 } });
      expect(mockChatTurn).toHaveBeenCalledTimes(1);
      const params = mockChatTurn.mock.calls[0][0];
      expect(params.systemPrompt).toBe(profile.identifySystemPrompt);
      expect(params.userMessage).toBe(profile.describeInput('in'));
      expect(params.repoDir).toBe(repoDir);
      expect(params.structuredOutput.schema).toBe(identifyStructuredSchema);
      expect(params.responseValidator).toBeDefined();
      expect(params.stage).toBe('plan');
      expect(params.allowEdits).toBeUndefined();
      expect(params.backendOverride).toBe('agent');
      expect(params.turnTimeouts).toEqual({ wallClockMs: 5, inactivityMs: 3 });
      expect(claims).toHaveLength(1);
    });

    it('re-keys claim ids so they cannot collide with fixed investigator ids', async () => {
      mockChatTurn.mockResolvedValue(reply({ claims: [createClaim('callers'), createClaim('tests')] }));
      const claims = await service.identify(base());
      expect(claims.map(claim => claim.id)).toEqual(['C1', 'C2']);
      expect(claims.map(claim => claim.statement)).toEqual(['statement callers', 'statement tests']);
    });

    it('caps a reply with 15 claims at MAX_CLAIMS', async () => {
      const claims = Array.from({ length: 15 }, (_v, index) => createClaim(`C${index}`));
      mockChatTurn.mockResolvedValue(reply({ claims }));
      expect(await service.identify(base())).toHaveLength(MAX_CLAIMS);
    });

    it.each([
      ['a malformed reply', () => mockChatTurn.mockResolvedValue({ content: 'not json' })],
      ['a rejected call', () => mockChatTurn.mockRejectedValue(new Error('boom'))],
    ])('returns no claims and logs the failure for %s', async (_label, arrange) => {
      arrange();
      expect(await service.identify(base())).toEqual([]);
      expect(logSpy).toHaveBeenCalledWith(
        'ERROR',
        expect.stringContaining('investigation.identify.failed'),
        'ctx',
      );
    });
  });

  describe('investigate', () => {
    const claims = ['C1', 'C2', 'C3'].map(createClaim);

    it('limits in-flight calls to the concurrency limit', async () => {
      let inFlight = 0;
      let peak = 0;
      mockChatTurn.mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setImmediate(resolve));
        inFlight -= 1;
        return reply(createReport());
      });
      await service.investigate({ ...base(), claims, concurrency: 2 });
      expect(mockChatTurn).toHaveBeenCalledTimes(5);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(2);
    });

    it('runs one at a time on the cli backend', async () => {
      let inFlight = 0;
      let peak = 0;
      mockChatTurn.mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setImmediate(resolve));
        inFlight -= 1;
        return reply(createReport());
      });
      await service.investigate({ ...base(), target: { backend: 'cli' }, claims });
      expect(peak).toBe(1);
    });

    it('uses the configured concurrency on the cli backend', async () => {
      let inFlight = 0;
      let peak = 0;
      mockChatTurn.mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setImmediate(resolve));
        inFlight -= 1;
        return reply(createReport());
      });
      await service.investigate({ ...base(), target: { backend: 'cli' }, claims, concurrency: 2 });
      expect(peak).toBe(2);
    });

    it('defaults to INVESTIGATION_CONCURRENCY on the agent backend', async () => {
      let inFlight = 0;
      let peak = 0;
      mockChatTurn.mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setImmediate(resolve));
        inFlight -= 1;
        return reply(createReport());
      });
      await service.investigate({ ...base(), claims: Array.from({ length: 8 }, (_v, i) => createClaim(`C${i}`)) });
      expect(peak).toBe(INVESTIGATION_CONCURRENCY);
    });

    it('numbers reports in claim then fixed order even when replies resolve out of order', async () => {
      mockChatTurn.mockImplementation(async (params: { userMessage: string }) => {
        const delayInMs = params.userMessage.startsWith('claim C1') ? 20 : 0;
        await new Promise(resolve => setTimeout(resolve, delayInMs));
        return reply(createReport());
      });
      const reports = await service.investigate({ ...base(), claims, concurrency: 5 });
      expect(reports.map(report => [report.id, report.claimId])).toEqual([
        ['R1', 'C1'],
        ['R2', 'C2'],
        ['R3', 'C3'],
        ['R4', 'callers'],
        ['R5', 'tests'],
      ]);
    });

    it('turns a rejecting task into an inconclusive report and logs it', async () => {
      mockChatTurn.mockImplementation(async (params: { userMessage: string }) => {
        if (params.userMessage.startsWith('claim C2')) throw new Error('boom');
        return reply(createReport());
      });
      const reports = await service.investigate({ ...base(), claims, concurrency: 2 });
      expect(reports[1].verdict).toBe('inconclusive');
      expect(reports[1].summary.startsWith('investigator failed: ')).toBe(true);
      expect(logSpy).toHaveBeenCalledWith('ERROR', expect.stringContaining('investigation.report.failed id=R2'), 'ctx');
    });

    it('marks an unparsable reply inconclusive', async () => {
      mockChatTurn.mockResolvedValue({ content: 'nonsense' });
      const reports = await service.investigate({ ...base(), claims: [claims[0]], concurrency: 1 });
      expect(reports[0].verdict).toBe('inconclusive');
      expect(reports[0].summary).toBe('investigator returned an unparsable report');
      expect(logSpy).toHaveBeenCalledWith(
        'WARN',
        expect.stringContaining('investigation.report.unparsable id=R1 chars=8 error='),
        'ctx',
      );
    });

    it('logs the schema error when a reply is JSON but not a report', async () => {
      mockChatTurn.mockResolvedValue({ content: JSON.stringify({ verdict: 'maybe' }) });
      const reports = await service.investigate({ ...base(), claims: [claims[0]], concurrency: 1 });
      expect(reports[0].verdict).toBe('inconclusive');
      expect(logSpy).toHaveBeenCalledWith(
        'WARN',
        expect.stringMatching(/investigation\.report\.unparsable id=R1[\s\S]*verdict/),
        'ctx',
      );
    });

    it('drops evidence whose quote is not on the cited line', async () => {
      const evidence = [{ file: 'a.ts', line: 1, quote: 'const nine = 9;' }];
      mockChatTurn.mockResolvedValue(reply(createReport({ evidence })));
      const reports = await service.investigate({ ...base(), claims: [claims[0]], concurrency: 1 });
      expect(reports[0].evidence).toEqual([]);
    });

    it('uses the investigator model and never a provider override', async () => {
      mockChatTurn.mockResolvedValue(reply(createReport()));
      await service.investigate({
        ...base(),
        target: { backend: 'agent', providerOverride: 'openai', modelOverride: 'big' },
        claims: [claims[0]],
        concurrency: 1,
      });
      expect(mockChatTurn).toHaveBeenCalled();
      const params = mockChatTurn.mock.calls[0][0];
      expect(params.providerOverride).toBeUndefined();
      expect(params.modelOverride).toBe(resolveInvestigatorModel('anthropic'));
    });

    it('accepts a report reply without id or claimId', async () => {
      mockChatTurn.mockResolvedValue(
        reply({ verdict: 'confirmed', summary: 'sum', evidence: [{ file: 'a.ts', line: 2, quote: 'const two = 2;' }] }),
      );
      const reports = await service.investigate({ ...base(), claims: [claims[0]], concurrency: 1 });
      expect(reports[0].verdict).toBe('confirmed');
      expect(reports[0].id).toBe('R1');
      expect(reports[0].claimId).toBe('C1');
      expect(reports[0].evidence).toHaveLength(1);
      const { schema } = mockChatTurn.mock.calls[0][0].structuredOutput;
      expect(schema).toBe(investigatorReplyStructuredSchema);
      expect(schema.properties.claimId).toBeUndefined();
    });
  });

  describe('run', () => {
    it.each([
      ['plan', buildPlanProfile({ action: 'feature', history: { repeatedIssues: [] } }), 3],
      ['review', reviewProfile, 2],
    ])('still runs the fixed investigators with no claims for the %s profile', async (_name, runProfile, fixedCount) => {
      mockChatTurn.mockImplementation(async (params: { systemPrompt: string }) =>
        params.systemPrompt === runProfile.identifySystemPrompt ? reply({ claims: [] }) : reply(createReport()));
      const result = await service.run({ ...base(), profile: runProfile, concurrency: 2 });
      expect(result.claims).toEqual([]);
      expect(result.reports).toHaveLength(fixedCount);
      expect(mockChatTurn).toHaveBeenCalledTimes(1 + fixedCount);
    });

    it('keeps investigators on the stage provider when identify uses a caller override', async () => {
      mockChatTurn.mockImplementation(async (params: { systemPrompt: string }) =>
        params.systemPrompt === profile.identifySystemPrompt
          ? reply({ claims: [createClaim('C1')] })
          : reply(createReport()));
      await service.run({
        ...base(),
        target: { backend: 'agent', providerOverride: 'openai', modelOverride: 'big' },
        concurrency: 2,
      });
      const [identifyCall, ...investigatorCalls] = mockChatTurn.mock.calls.map(([params]) => params);
      expect(identifyCall.providerOverride).toBe('openai');
      expect(identifyCall.modelOverride).toBe('big');
      expect(investigatorCalls).toHaveLength(3);
      for (const params of investigatorCalls) {
        expect(params.providerOverride).toBeUndefined();
        expect(params.modelOverride).toBe(resolveInvestigatorModel('anthropic'));
      }
    });

    it('runs the earlier-rounds investigator for a fix plan with history', async () => {
      const fixProfile = buildPlanProfile({
        action: 'fix',
        history: { repeatedIssues: [], previousPlanPath: 'plan.json', previousDiffPath: 'round.diff' },
      });
      mockChatTurn.mockImplementation(async (params: { systemPrompt: string }) =>
        params.systemPrompt === fixProfile.identifySystemPrompt ? reply({ claims: [] }) : reply(createReport()));
      const result = await service.run({ ...base(), profile: fixProfile, concurrency: 2 });
      expect(result.reports.map(report => report.claimId)).toEqual(['callers', 'tests', 'reuse', 'earlier-rounds']);
      expect(mockChatTurn.mock.calls).toHaveLength(5);
      const messages: string[] = mockChatTurn.mock.calls.map(([params]) => params.userMessage);
      expect(messages.some(message => message.includes('plan.json') && message.includes('round.diff'))).toBe(true);
    });

    it('starts the fixed investigators while identify is still running', async () => {
      let finishIdentify: (value: unknown) => void = () => undefined;
      mockChatTurn.mockImplementation((params: { systemPrompt: string }) =>
        params.systemPrompt === profile.identifySystemPrompt
          ? new Promise(resolve => { finishIdentify = resolve; })
          : Promise.resolve(reply(createReport())));
      const running = service.run({ ...base(), concurrency: 2 });
      await new Promise(resolve => setImmediate(resolve));
      const messagesBeforeIdentifyFinishes: string[] = mockChatTurn.mock.calls.map(([params]) => params.userMessage);
      finishIdentify(reply({ claims: [] }));
      await running;
      expect(messagesBeforeIdentifyFinishes).toEqual(expect.arrayContaining(['callers in', 'tests in']));
    });

    it('numbers the early fixed reports after the claim reports', async () => {
      mockChatTurn.mockImplementation(async (params: { systemPrompt: string }) =>
        params.systemPrompt === profile.identifySystemPrompt
          ? reply({ claims: [createClaim('a'), createClaim('b')] })
          : reply(createReport()));
      const { reports } = await service.run({ ...base(), concurrency: 2 });
      expect(reports.map(report => [report.id, report.claimId])).toEqual([
        ['R1', 'C1'],
        ['R2', 'C2'],
        ['R3', 'callers'],
        ['R4', 'tests'],
      ]);
    });

    it('returns an empty run for the implement profile with no claims', async () => {
      mockChatTurn.mockResolvedValue(reply({ claims: [] }));
      const result = await service.run({ ...base(), profile: implementProfile, concurrency: 2 });
      expect(result).toEqual({ claims: [], reports: [] });
      expect(mockChatTurn.mock.calls).toHaveLength(1);
      expect(mockResolveTargetForStage.mock.calls).toHaveLength(0);
      const messages: string[] = logSpy.mock.calls.map(([, message]) => message);
      expect(messages.filter(message => message.startsWith('investigation.investigate.start'))).toHaveLength(0);
    });

    it('rejects a non-positive concurrency before calling identify', async () => {
      await expect(service.run({ ...base(), concurrency: 0 })).rejects.toBeInstanceOf(ValidationError);
      expect(mockChatTurn.mock.calls).toHaveLength(0);
    });

    it('rejects a non-positive concurrency on the cli backend', async () => {
      await expect(service.run({ ...base(), target: { backend: 'cli' }, concurrency: 0 }))
        .rejects.toBeInstanceOf(ValidationError);
      expect(mockChatTurn.mock.calls).toHaveLength(0);
    });
  });
});
