import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { dedupeRepoDirs, dedupeRepoInputs, withDedupedRepos } from './dedupe-repo-dirs';

describe('deduping context repository directories', () => {
  let root: string;
  let anchorDir: string;
  let otherDir: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dedupe-repos-')));
    anchorDir = path.join(root, 'anchor');
    otherDir = path.join(root, 'other');
    fs.mkdirSync(anchorDir);
    fs.mkdirSync(otherDir);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('drops repeated directories', () => {
    expect(dedupeRepoDirs({ anchorDir, repoDirs: [otherDir, otherDir] })).toEqual([otherDir]);
  });

  it('drops the anchor so passing the current repo is a no-op', () => {
    expect(dedupeRepoDirs({ anchorDir, repoDirs: [anchorDir] })).toEqual([]);
  });

  it('treats a symlink to the same directory as a repeat', () => {
    const link = path.join(root, 'link');
    fs.symlinkSync(otherDir, link);

    expect(dedupeRepoDirs({ anchorDir, repoDirs: [otherDir, link] })).toEqual([otherDir]);
  });

  it('treats a symlink to the anchor as the anchor', () => {
    const link = path.join(root, 'anchor-link');
    fs.symlinkSync(anchorDir, link);

    expect(dedupeRepoDirs({ anchorDir, repoDirs: [link] })).toEqual([]);
  });
});

describe('deduping repository inputs', () => {
  let root: string;
  let apiDir: string;
  let webDir: string;
  let cwdSpy: jest.SpyInstance;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dedupe-inputs-')));
    apiDir = path.join(root, 'api');
    webDir = path.join(root, 'web');
    fs.mkdirSync(apiDir);
    fs.mkdirSync(webDir);
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(root);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('drops a repeated token', () => {
    const result = dedupeRepoInputs(['api', 'api']);

    expect(result).toEqual(['api']);
    expect(cwdSpy).toHaveBeenCalled();
  });

  it('drops a later bare name that resolves to an earlier absolute path', () => {
    const result = dedupeRepoInputs([apiDir, 'web', 'api']);

    expect(result).toEqual([apiDir, 'web']);
    expect(cwdSpy).toHaveBeenCalled();
  });

  it('drops a symlink to an earlier directory', () => {
    const link = path.join(root, 'link');
    fs.symlinkSync(apiDir, link);

    const result = dedupeRepoInputs([apiDir, link]);

    expect(result).toEqual([apiDir]);
    expect(cwdSpy).toHaveBeenCalled();
  });

  it('keeps the first raw token and input order', () => {
    const result = dedupeRepoInputs(['web', apiDir, webDir, 'api']);

    expect(result).toEqual(['web', apiDir]);
    expect(cwdSpy).toHaveBeenCalled();
  });

  it('keeps unresolvable tokens', () => {
    const result = dedupeRepoInputs(['missing-one', 'missing-two', 'missing-one']);

    expect(result).toEqual(['missing-one', 'missing-two']);
    expect(cwdSpy).toHaveBeenCalled();
  });
});

describe('deduping repos inside command options', () => {
  let root: string;
  let cwdSpy: jest.SpyInstance;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dedupe-options-')));
    fs.mkdirSync(path.join(root, 'api'));
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(root);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('returns undefined options as they are', () => {
    expect(withDedupedRepos(undefined)).toBeUndefined();
  });

  it('returns the same object when repos is empty or missing', () => {
    const emptyRepos = { repos: [] as string[] };
    const noRepos: { dryRun: boolean; repos?: string[] } = { dryRun: true };

    expect(withDedupedRepos(emptyRepos)).toBe(emptyRepos);
    expect(withDedupedRepos(noRepos)).toBe(noRepos);
  });

  it('returns a copy with deduped repos otherwise', () => {
    const options = { dryRun: true, repos: ['api', 'api'] };

    const result = withDedupedRepos(options);

    expect(result).toEqual({ dryRun: true, repos: ['api'] });
    expect(result).not.toBe(options);
    expect(options.repos).toEqual(['api', 'api']);
    expect(cwdSpy).toHaveBeenCalled();
  });
});
