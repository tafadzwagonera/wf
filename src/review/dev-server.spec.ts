import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { AddressInfo } from 'net';
import { createTempDir } from '../common/testing/temp-dir';
import { ExecutionError } from '../common/utils/errors';
import { DevServerHandle, startDevServer } from './dev-server';

const serverCommand = (port: number): string =>
  `node -e "require('http').createServer((q,r)=>r.end('ok')).listen(${port},'127.0.0.1')"`;

const reserveFreePort = async (): Promise<number> => {
  const server = http.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
};

const answers = async (url: string): Promise<boolean> =>
  fetch(url, { signal: AbortSignal.timeout(500) }).then(() => true, () => false);

describe('startDevServer', () => {
  let handle: DevServerHandle | undefined;

  afterEach(async () => {
    await handle?.stop();
    handle = undefined;
    jest.restoreAllMocks();
  });

  it('resolves once the url answers and releases the port on stop', async () => {
    const port = await reserveFreePort();
    const url = `http://127.0.0.1:${port}`;
    handle = await startDevServer({ command: serverCommand(port), url, cwd: createTempDir('dev-server'), readyTimeoutMs: 10_000 });
    expect(handle.url).toBe(url);
    expect(handle.pid).toBeGreaterThan(0);
    expect(await answers(url)).toBe(true);
    await handle.stop();
    expect(await answers(url)).toBe(false);
  });

  it('treats a redirect reply as ready without waiting for the redirect target to render', async () => {
    const port = await reserveFreePort();
    const redirectingServer = `node -e "require('http').createServer((q,r)=>{`
      + `if(q.url==='/'){r.writeHead(301,{location:'/slow'});r.end();return}`
      + `setTimeout(()=>r.end('ok'),3000)}).listen(${port},'127.0.0.1')"`;

    handle = await startDevServer({
      command: redirectingServer, url: `http://127.0.0.1:${port}`, cwd: createTempDir('dev-server'), readyTimeoutMs: 2000,
    });

    expect(handle.pid).toBeGreaterThan(0);
  });

  it('stop is idempotent', async () => {
    const port = await reserveFreePort();
    handle = await startDevServer({
      command: serverCommand(port), url: `http://127.0.0.1:${port}`, cwd: createTempDir('dev-server'), readyTimeoutMs: 10_000,
    });
    await handle.stop();
    await expect(handle.stop()).resolves.toBeUndefined();
  });

  it('rejects with the url, timeout and output tail when the server never answers', async () => {
    const port = await reserveFreePort();
    const url = `http://127.0.0.1:${port}`;
    const cwd = createTempDir('dev-server');
    const command = `node -e "require('fs').writeFileSync('pid.txt',String(process.pid));console.log('booting-sentinel');setInterval(()=>{},1000)"`;
    const error = await startDevServer({ command, url, cwd, readyTimeoutMs: 1200 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExecutionError);
    expect((error as Error).message).toContain(url);
    expect((error as Error).message).toContain('1200');
    expect((error as Error).message).toContain('booting-sentinel');
    const pid = Number(fs.readFileSync(path.join(cwd, 'pid.txt'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('rejects early when the child exits before answering', async () => {
    const port = await reserveFreePort();
    const started = Date.now();
    const error = await startDevServer({
      command: `node -e "console.error('crash-sentinel');process.exit(3)"`,
      url: `http://127.0.0.1:${port}`,
      cwd: createTempDir('dev-server'),
      readyTimeoutMs: 20_000,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExecutionError);
    expect((error as Error).message).toContain('crash-sentinel');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('passes extra environment variables to the command', async () => {
    const port = await reserveFreePort();
    const cwd = createTempDir('dev-server');
    const command = `node -e "require('http').createServer((q,r)=>r.end(process.env.PORT)).listen(process.env.PORT,'127.0.0.1')"`;
    handle = await startDevServer({
      command, url: `http://127.0.0.1:${port}`, cwd, readyTimeoutMs: 10_000, env: { PORT: String(port) },
    });
    const body = await fetch(`http://127.0.0.1:${port}`).then(response => response.text());
    expect(body).toBe(String(port));
  });

  it('rejects before spawning when the url already answers', async () => {
    const port = await reserveFreePort();
    const url = `http://127.0.0.1:${port}`;
    const existing = http.createServer((_request, response) => response.end('stale'));
    await new Promise<void>(resolve => existing.listen(port, '127.0.0.1', resolve));
    try {
      await expect(startDevServer({
        command: 'node -e "process.exit(0)"', url, cwd: createTempDir('dev-server'), readyTimeoutMs: 5000,
      })).rejects.toThrow(`Something already answers at ${url}; stop it or change stages.review.verifyUi.serve.url`);
    } finally {
      await new Promise<void>(resolve => existing.close(() => resolve()));
    }
  });
});
