import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { dedupeRepoDirs } from './dedupe-repo-dirs';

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
