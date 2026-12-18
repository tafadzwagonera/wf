import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { once } from 'node:events';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  distMainPath,
  readWfLogs,
  setupImplementHarness,
  type ImplementHarness,
  type RunResult,
} from './implement-cli-harness';

const plannedFiles = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
const planSteps = ['Step 0: update src/a.ts', 'Step 1: update src/a.ts'];
const stubReplyText = JSON.stringify({ statuses: [], findings: [] });

export type StubRequest = { url: string; body: Record<string, unknown> };

export type RecordingStub = { server: http.Server; baseUrl: string; requests: StubRequest[] };

export type NestedBackendCase = {
  ai: Record<string, unknown>[];
  planStepVerification: Record<string, unknown>;
};

const readJsonBody = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
  } catch {
    return {};
  }
};

const chatCompletionReply = (): string => JSON.stringify({
  id: 'chatcmpl-stub', object: 'chat.completion', model: 'stub',
  choices: [{ index: 0, message: { role: 'assistant', content: stubReplyText }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

const anthropicMessageReply = (): string => JSON.stringify({
  id: 'msg_stub', type: 'message', role: 'assistant', model: 'stub',
  content: [{ type: 'text', text: stubReplyText }], stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 5 },
});

const respond = (res: http.ServerResponse, url: string): void => {
  const replies: Array<[string, () => string]> = [
    ['/v1/chat/completions', chatCompletionReply],
    ['/v1/messages', anthropicMessageReply],
  ];
  const reply = replies.find(([prefix]) => url.startsWith(prefix));
  res.writeHead(reply ? 200 : 404, { 'Content-Type': 'application/json' });
  res.end(reply ? reply[1]() : JSON.stringify({ error: { message: `not stubbed: ${url}` } }));
};

const boundBaseUrl = (server: http.Server): string => {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub server failed to bind');
  return `http://127.0.0.1:${address.port}`;
};

export const startRecordingStub = async (): Promise<RecordingStub> => {
  const requests: StubRequest[] = [];
  const server = http.createServer((req, res) => {
    void readJsonBody(req).then(body => {
      requests.push({ url: req.url ?? '', body });
      respond(res, req.url ?? '');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, baseUrl: boundBaseUrl(server), requests };
};

export const stopRecordingStub = async (stub: RecordingStub): Promise<void> => {
  stub.server.close();
  await once(stub.server, 'close');
};

export const requestsTo = (stub: RecordingStub, pathPrefix: string): StubRequest[] =>
  stub.requests.filter(request => request.url.startsWith(pathPrefix));

const buildConfigSource = ({ ai, planStepVerification }: NestedBackendCase): string => {
  const config = {
    ai,
    stages: { implement: { provider: 'anthropic', backend: 'cli', planStepVerification } },
  };
  return `module.exports = ${JSON.stringify(config, null, 2)};\n`;
};

export const setupNestedBackendHarness = (prefix: string, scenario: NestedBackendCase): ImplementHarness => {
  const harness = setupImplementHarness(
    prefix, 'intentFidelity', plannedFiles, { steps: planSteps, estimatedComplexity: 'medium' },
  );
  fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), buildConfigSource(scenario), 'utf-8');
  return harness;
};

const buildRunEnv = (harness: ImplementHarness, stub: RecordingStub): NodeJS.ProcessEnv => ({
  ...process.env,
  HOME: harness.homeDir,
  PATH: `${harness.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
  OPENAI_BASE_URL: `${stub.baseUrl}/v1`,
  OPENAI_API_KEY: 'test-key',
  ANTHROPIC_BASE_URL: stub.baseUrl,
  ANTHROPIC_API_KEY: 'test-key',
  WF_SKIP_CLI_VERSION_CHECK: '1',
});

const collectOutput = (child: ChildProcessWithoutNullStreams): (() => string) => {
  let output = '';
  const append = (chunk: unknown): void => {
    output += String(chunk);
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  return () => output;
};

export const runImplementAgainstStub = (
  harness: ImplementHarness, stub: RecordingStub, timeoutMs = 120_000,
): Promise<RunResult> => new Promise(resolve => {
  const args = [distMainPath, 'issue:implement', harness.planPath, '--silent', '--no-branch', '--skip-install'];
  const child = spawn('node', args, { cwd: harness.repoDir, env: buildRunEnv(harness, stub) });
  const output = collectOutput(child);
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  child.on('close', code => {
    clearTimeout(timer);
    resolve({ exitCode: code, output: output() });
  });
});

export const readAssessorBackendLines = (harness: ImplementHarness): string[] =>
  readWfLogs(harness).split('\n').filter(line => line.includes('plan-step-verification.assessor-backend'));
