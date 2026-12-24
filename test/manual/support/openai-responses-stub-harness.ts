import * as http from 'node:http';
import * as path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { restoreEnv, withEnv } from '../../../src/common/testing/env';

const projectRoot = path.resolve(__dirname, '../../..');
const distMainPath = path.join(projectRoot, 'dist', 'main.js');

export type ScriptedFunctionCall = { kind: 'function_call'; callId: string; name: string; args: Record<string, unknown> };
export type ScriptedMessage = { kind: 'message'; text: string };
export type ScriptedError = { kind: 'error'; status: number; message: string };
export type ScriptedDrop = { kind: 'drop' };
export type ScriptedHang = { kind: 'hang' };
export type ScriptedPaced = { kind: 'paced'; ticks: number; intervalInMs: number; text: string };
export type ScriptedOutput
  = | ScriptedFunctionCall | ScriptedMessage | ScriptedError | ScriptedDrop | ScriptedHang | ScriptedPaced;

export type RecordedTool = { type?: string; name?: string; parameters?: Record<string, unknown> };

export type RecordedRequest = {
  previousResponseId?: string;
  instructions: string;
  input: unknown;
  stream: boolean;
  text: unknown;
  tools: RecordedTool[];
};

export type OpenAiResponsesStub = {
  server: http.Server;
  baseUrl: string;
  requests: () => RecordedRequest[];
};

type StubState = { script: ScriptedOutput[]; served: number; requests: RecordedRequest[] };

const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };

type ScriptedResponse = ScriptedFunctionCall | ScriptedMessage;

const toOutputItem = (output: ScriptedResponse, index: number): Record<string, unknown> => (
  output.kind === 'function_call'
    ? {
        type: 'function_call', id: `fc_${index}`, call_id: output.callId, name: output.name,
        arguments: JSON.stringify(output.args), status: 'completed',
      }
    : {
        type: 'message', id: `msg_${index}`, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: output.text, annotations: [] }],
      }
);

const buildResponse = (output: ScriptedResponse, index: number): Record<string, unknown> => ({
  id: `resp_${index}`, object: 'response', created_at: 0, status: 'completed', model: 'stub',
  output: [toOutputItem(output, index)], usage,
});

const writeSseEvent = (res: http.ServerResponse, type: string, payload: Record<string, unknown>): void => {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: 0, ...payload })}\n\n`);
};

const toRecordedRequest = (body: string): RecordedRequest => {
  const parsed: unknown = JSON.parse(body);
  const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  return {
    ...(typeof record['previous_response_id'] === 'string' && { previousResponseId: record['previous_response_id'] }),
    instructions: typeof record['instructions'] === 'string' ? record['instructions'] : '',
    input: record['input'],
    stream: record['stream'] === true,
    text: record['text'],
    tools: Array.isArray(record['tools']) ? record['tools'] as RecordedTool[] : [],
  };
};

const respondAsStream = (res: http.ServerResponse, response: Record<string, unknown>): void => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  writeSseEvent(res, 'response.created', { response: { ...response, status: 'in_progress', output: [] } });
  writeSseEvent(res, 'response.completed', { response });
  res.end();
};

const respondAsJson = (res: http.ServerResponse, response: Record<string, unknown>): void => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(response));
};

const respondWithError = (res: http.ServerResponse, status: number, message: string): void => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message, type: 'invalid_request_error' } }));
};

type ScriptedFailure = ScriptedError | ScriptedDrop;

const respondWithFailure = (output: ScriptedFailure | undefined, served: number, res: http.ServerResponse): void => {
  if (output?.kind === 'drop') res.socket?.destroy();
  else if (output) respondWithError(res, output.status, output.message);
  else respondWithError(res, 500, `stub script exhausted after ${served} responses`);
};

const inProgressShell = (index: number): Record<string, unknown> => (
  { id: `resp_${index}`, object: 'response', created_at: 0, status: 'in_progress', model: 'stub', output: [] }
);

const respondAndHang = (res: http.ServerResponse, index: number): void => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  writeSseEvent(res, 'response.created', { response: inProgressShell(index) });
};

const respondPaced = (res: http.ServerResponse, output: ScriptedPaced, index: number): void => {
  respondAndHang(res, index);
  let ticksLeft = output.ticks;
  const timer = setInterval(() => {
    ticksLeft -= 1;
    if (ticksLeft > 0) return writeSseEvent(res, 'response.in_progress', { response: inProgressShell(index) });
    clearInterval(timer);
    writeSseEvent(res, 'response.completed', { response: buildResponse({ kind: 'message', text: output.text }, index) });
    res.end();
  }, output.intervalInMs);
  res.on('close', () => clearInterval(timer));
};

const respond = (state: StubState, request: RecordedRequest, res: http.ServerResponse): void => {
  const output = state.script[state.served];
  const index = state.served;
  state.served += 1;
  if (output?.kind === 'hang') return respondAndHang(res, index);
  if (output?.kind === 'paced') return respondPaced(res, output, index);
  if (output?.kind !== 'function_call' && output?.kind !== 'message') return respondWithFailure(output, index, res);
  const response = buildResponse(output, index);
  if (request.stream) respondAsStream(res, response);
  else respondAsJson(res, response);
};

const createStubServer = (state: StubState): http.Server => http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', chunk => chunks.push(Buffer.from(chunk)));
  req.on('end', () => {
    const request = toRecordedRequest(Buffer.concat(chunks).toString('utf-8'));
    state.requests.push(request);
    respond(state, request, res);
  });
});

const boundBaseUrl = (server: http.Server): string => {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub server failed to bind');
  return `http://127.0.0.1:${address.port}`;
};

export const startOpenAiResponsesStub = async (script: ScriptedOutput[]): Promise<OpenAiResponsesStub> => {
  const state: StubState = { script, served: 0, requests: [] };
  const server = createStubServer(state);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, baseUrl: boundBaseUrl(server), requests: () => state.requests };
};

export const stopOpenAiResponsesStub = async (stub: OpenAiResponsesStub): Promise<void> => {
  stub.server.close();
  await once(stub.server, 'close');
};

export const buildOpenAiAgentConfig = (stage: 'review' | 'plan'): string => [
  'module.exports = {',
  '  ai: [',
  "    { provider: 'openai', model: 'gpt-5.6-luna', default: true, apiKey: 'test-key' },",
  '  ],',
  '  stages: {',
  `    ${stage}: { provider: 'openai', backend: 'agent', model: 'gpt-5.6-luna' },`,
  '  },',
  '};',
  '',
].join('\n');

export const findTool = (request: RecordedRequest, name: string): RecordedTool | undefined =>
  request.tools.find(tool => tool.type === 'function' && tool.name === name);

export const toolNames = (request: RecordedRequest): string[] =>
  request.tools.map(tool => tool.name ?? '').filter(Boolean).sort((a, b) => a.localeCompare(b));

export const readOnlyToolNames = ['list_files', 'read_file', 'run_readonly_command', 'search_files'];

export type StubCliRun = { exitCode: number | null; output: string };

type StubCliHarness = { repoDir: string; homeDir: string; binDir: string };

const spawnWfCli = (repoDir: string, args: string[], timeoutInMs: number): Promise<StubCliRun> =>
  new Promise(resolve => {
    const child = spawn('node', [distMainPath, ...args], { cwd: repoDir });
    const chunks: string[] = [];
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', chunk => chunks.push(String(chunk)));
    child.stderr.on('data', chunk => chunks.push(String(chunk)));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutInMs);
    child.on('close', exitCode => {
      clearTimeout(timer);
      resolve({ exitCode, output: chunks.join('') });
    });
  });

const buildStubEnv = (harness: StubCliHarness, stub: OpenAiResponsesStub): Record<string, string> => ({
  HOME: harness.homeDir,
  PATH: `${harness.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
  WF_SKIP_CLI_VERSION_CHECK: '1',
  OPENAI_BASE_URL: stub.baseUrl,
  OPENAI_AGENTS_DISABLE_TRACING: '1',
});

export const runWfCliAgainstStub = async (
  harness: StubCliHarness, stub: OpenAiResponsesStub, args: string[], timeoutInMs = 120_000,
): Promise<StubCliRun> => {
  withEnv(buildStubEnv(harness, stub));
  try {
    return await spawnWfCli(harness.repoDir, args, timeoutInMs);
  } finally {
    restoreEnv();
  }
};
