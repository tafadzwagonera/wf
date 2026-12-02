import { UI_SERVE_DEFAULT_PORT } from '../common/constant';
import { resolveUiServe } from './resolve-ui-serve';

describe('resolveUiServe', () => {
  afterEach(() => jest.restoreAllMocks());

  it('defaults the port and derives the url from it', () => {
    expect(resolveUiServe({ command: 'yarn dev' })).toEqual({
      command: 'yarn dev', port: UI_SERVE_DEFAULT_PORT, url: `http://127.0.0.1:${UI_SERVE_DEFAULT_PORT}`,
    });
  });

  it('derives the url from a configured port', () => {
    expect(resolveUiServe({ command: 'yarn dev', port: 5555 })).toMatchObject({ port: 5555, url: 'http://127.0.0.1:5555' });
  });

  it('keeps an explicit url', () => {
    expect(resolveUiServe({ command: 'yarn dev', url: 'http://localhost:9000' }).url).toBe('http://localhost:9000');
  });

  it.each([
    ['http://localhost:9000', 9000],
    ['http://localhost', 80],
    ['https://localhost', 443],
  ])('takes the port from url %s when no port is set', (url, expected) => {
    expect(resolveUiServe({ command: 'yarn dev --port {port}', url })).toEqual({
      command: `yarn dev --port ${expected}`, port: expected, url,
    });
  });

  it('replaces every {port} placeholder in the command', () => {
    expect(resolveUiServe({ command: 'yarn dev --port {port} --origin {port}', port: 5555 }).command)
      .toBe('yarn dev --port 5555 --origin 5555');
  });

  it('keeps the default port out of well-known ranges', () => {
    expect(UI_SERVE_DEFAULT_PORT).toBeGreaterThan(10_000);
    expect(UI_SERVE_DEFAULT_PORT).toBeLessThan(49_152);
    expect([3000, 3001, 4173, 4200, 5000, 5173, 8000, 8080, 8888]).not.toContain(UI_SERVE_DEFAULT_PORT);
  });
});
