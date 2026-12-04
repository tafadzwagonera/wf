import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = fs.mkdtempSync(path.join(process.cwd(), '.jira-api-mode-smoke-'));
const main = path.resolve(__dirname, '../../dist/main.js');
const preload = path.join(root, 'mock-jira.cjs');
const requestsFile = path.join(root, 'requests.jsonl');
const auth = 'Basic dGVzdEBleGFtcGxlLmNvbTp0ZXN0LXRva2Vu';
const adapter = String.raw`
const fs = require('node:fs');
const axios = require('axios');
axios.defaults.adapter = async config => {
  fs.appendFileSync(process.env.JIRA_REQUESTS, JSON.stringify({ url: config.url, authorization: config.headers.Authorization }) + '\n');
  if (config.url.endsWith('/_edge/tenant_info')) {
    if (process.env.JIRA_LOOKUP_FAIL === '1') throw new Error('lookup unavailable');
    return { data: { cloudId: 'cloud-1' }, status: 200, statusText: 'OK', headers: {}, config };
  }
  return { data: { key: 'TEST-1', id: '1', fields: { summary: 'Title', status: { name: 'Open' }, issuetype: { name: 'Task' }, created: '2024-01-01', updated: '2024-01-01' } }, status: 200, statusText: 'OK', headers: {}, config };
};
`;

type Request = { url: string; authorization?: string };

const run = (legacy: boolean, mode: string, failLookup = false) => {
  fs.writeFileSync(path.join(root, 'wf.config.js'), `module.exports = ${JSON.stringify({
    tracker: 'jira', atlassian: { baseUrl: 'https://example.atlassian.net', email: 'test@example.com',
      jira: { apiToken: 'test-token', legacyApiMode: legacy } },
  })};`);
  fs.writeFileSync(requestsFile, '');
  const result = spawnSync(process.execPath, [main, 'issue:fetch', 'TEST-1', '--silent', '--jira-api-mode', mode], {
    cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: `--require=${preload}`,
      WF_HOME: path.join(root, 'home'), WF_REPOS_DIR: path.join(root, 'repos'), JIRA_REQUESTS: requestsFile,
      JIRA_LOOKUP_FAIL: failLookup ? '1' : '0' },
  });
  const requests: Request[] = fs.readFileSync(requestsFile, 'utf8').trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line));
  return { result, requests };
};

try {
  fs.writeFileSync(preload, adapter);
  const scoped = run(true, 'scoped');
  assert.equal(scoped.result.status, 0, scoped.result.stderr);
  assert.deepEqual(scoped.requests, [
    { url: 'https://example.atlassian.net/_edge/tenant_info' },
    { url: 'https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/TEST-1', authorization: auth },
  ]);
  const legacy = run(false, 'legacy');
  assert.equal(legacy.result.status, 0, legacy.result.stderr);
  assert.deepEqual(legacy.requests, [{ url: 'https://example.atlassian.net/rest/api/3/issue/TEST-1', authorization: auth }]);
  const failure = run(true, 'scoped', true);
  assert.notEqual(failure.result.status, 0);
  assert.deepEqual(failure.requests, [{ url: 'https://example.atlassian.net/_edge/tenant_info' }]);
  console.log('Jira API mode smoke test passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
