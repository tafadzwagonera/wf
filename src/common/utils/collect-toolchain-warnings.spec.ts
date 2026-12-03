import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { collectToolchainWarnings } from './collect-toolchain-warnings';

let dir: string;

describe('collectToolchainWarnings', () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-toolchain-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('warns when engines.node is not satisfied by the running Node', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ engines: { node: '>=24' } }));

    const warnings = collectToolchainWarnings({ projectDir: dir, packageManager: 'npm', nodeVersion: 'v22.23.4' });

    expect(warnings).toEqual([expect.stringContaining('engines.node asks for >=24')]);
  });

  it('stays quiet when .nvmrc, .node-version and .tool-versions agree with the running Node', () => {
    fs.writeFileSync(path.join(dir, '.nvmrc'), 'v22');
    fs.writeFileSync(path.join(dir, '.node-version'), '22.23.4');
    fs.writeFileSync(path.join(dir, '.tool-versions'), 'nodejs 22.23.4\n');

    expect(collectToolchainWarnings({ projectDir: dir, packageManager: 'npm', nodeVersion: 'v22.23.4' })).toEqual([]);
  });

  it('warns for a .tool-versions mismatch and ignores unparseable aliases like lts/*', () => {
    fs.writeFileSync(path.join(dir, '.nvmrc'), 'lts/*');
    fs.writeFileSync(path.join(dir, '.tool-versions'), 'nodejs 24.15.0\n');

    const warnings = collectToolchainWarnings({ projectDir: dir, packageManager: 'npm', nodeVersion: 'v22.23.4' });

    expect(warnings).toEqual([expect.stringContaining('.tool-versions asks for 24.15.0')]);
  });

  it.each(['iron', 'hydrogen'])('skips the unparseable .nvmrc codename %s', codename => {
    fs.writeFileSync(path.join(dir, '.nvmrc'), codename);

    expect(collectToolchainWarnings({ projectDir: dir, packageManager: 'npm', nodeVersion: 'v22.23.4' })).toEqual([]);
  });

  it('still warns for a numeric .nvmrc that Node 22 does not satisfy', () => {
    fs.writeFileSync(path.join(dir, '.nvmrc'), '18');

    const warnings = collectToolchainWarnings({ projectDir: dir, packageManager: 'npm', nodeVersion: 'v22.23.4' });

    expect(warnings).toEqual([expect.stringContaining('18')]);
  });

  it('compares hyphen ranges in engines.node', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ engines: { node: '18.0.0 - 20.0.0' } }));

    const warnings = collectToolchainWarnings({ projectDir: dir, packageManager: 'npm', nodeVersion: 'v22.23.4' });

    expect(warnings).toEqual([expect.stringContaining('asks for 18.0.0 - 20.0.0')]);
  });

  it('compares engines.<pm> with the installed package manager version', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ engines: { npm: '10.x' } }));
    const mockReadVersion = jest.fn().mockReturnValue('9.8.1');

    const warnings = collectToolchainWarnings({
      projectDir: dir, packageManager: 'npm', nodeVersion: 'v22.23.4', readPackageManagerVersion: mockReadVersion,
    });

    expect(mockReadVersion).toHaveBeenCalledTimes(1);
    expect(mockReadVersion.mock.calls[0]).toEqual(['npm', dir]);
    expect(warnings).toEqual([expect.stringContaining('npm 9.8.1 is installed')]);
  });

  it('does not run the package manager when no engines.<pm> is declared', () => {
    const mockReadVersion = jest.fn();

    collectToolchainWarnings({ projectDir: dir, packageManager: 'npm', readPackageManagerVersion: mockReadVersion });

    expect(mockReadVersion).not.toHaveBeenCalled();
  });
});
