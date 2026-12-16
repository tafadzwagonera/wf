import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getCommandHelpCatalog, listCommandFiles } from './help-catalog-parser';

const sourceRoot = path.join(__dirname, '..');
const catalog = getCommandHelpCatalog(sourceRoot);

describe('getCommandHelpCatalog over a source root', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'help-catalog-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('orders same-named command files by relative path', () => {
    const dupSource = "@Command({ name: 'dup', description: 'Dup' })\nexport class DupCommand {}\n";
    fs.mkdirSync(path.join(tempDir, 'z'), { recursive: true });
    fs.mkdirSync(path.join(tempDir, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'z', 'dup.command.ts'), dupSource);
    fs.writeFileSync(path.join(tempDir, 'a', 'b', 'dup.command.ts'), dupSource);

    expect(listCommandFiles(tempDir)).toEqual([
      path.join('a', 'b', 'dup.command.ts'),
      path.join('z', 'dup.command.ts')
    ]);
  });

  it('finds *.command.ts files in nested folders', () => {
    const nestedDir = path.join(tempDir, 'nested');
    fs.mkdirSync(nestedDir);
    fs.writeFileSync(
      path.join(nestedDir, 'foo.command.ts'),
      "@Command({ name: 'foo', description: 'Foo command' })\nexport class FooCommand {}\n"
    );
    fs.writeFileSync(
      path.join(nestedDir, 'foo.helper.ts'),
      "@Command({ name: 'ignored', description: 'Ignored command' })\nexport class Helper {}\n"
    );

    const nestedCatalog = getCommandHelpCatalog(tempDir);

    expect(Object.keys(nestedCatalog)).toEqual(['foo']);
    expect(nestedCatalog.foo.description).toBe('Foo command');
  });

  it('catalog from src root matches the committed snapshot', () => {
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'commands-help.catalog.json'), 'utf8')
    );

    expect(JSON.stringify(catalog)).toBe(JSON.stringify(snapshot));
  });
});

describe('getCommandHelpCatalog', () => {
  it('exposes the issue:review --session-id example', () => {
    const examples = catalog['issue:review']?.examples ?? [];
    const uuidExample = examples.find(e => e.command.includes('--session-id 0a075b56-9a9f-4ce0-98c7-c3a49839c084'));
    expect(uuidExample).toBeDefined();
    expect(uuidExample?.command).toBe('wf issue:review --ticket-key PROJ-2971 --session-id 0a075b56-9a9f-4ce0-98c7-c3a49839c084 -r repo-b');
  });

  it('exposes all 9 issue:generate examples', () => {
    const examples = catalog['issue:generate']?.examples ?? [];
    expect(examples).toHaveLength(9);
  });

  it('preserves option abbreviations from command decorators', () => {
    const entry = catalog['issue:generate'];

    expect(entry.options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          flags: '-f, --format <format>',
          description: 'Output format (json|md|yaml|yml) - default: md',
        }),
        expect.objectContaining({
          flags: '-r, --repos <repos...>',
          description:
            'Space-separated repositories; the first repo anchors artifact storage and read context, remaining repos provide additional read context for the AI. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects). '
            + 'Optional inside a repos dir where cwd is the anchor, otherwise the first repo is the anchor and is confirmed.',
        }),
      ])
    );
  });

  it('extracts example comments alongside command strings', () => {
    const entry = catalog['issue:generate'];

    expect(entry.examples).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          comment: 'Generate ticket from a URL',
          command: 'wf issue:generate https://example.com/spec',
        }),
        expect.objectContaining({
          comment: 'Generate with multiple repos so repo conventions, formatter rules, and git hooks are compared across checkouts',
          command: 'wf issue:generate ./requirements.md -r primary-repo secondary-repo --save',
        }),
        expect.objectContaining({
          comment: 'Save with overridden title',
          command: 'wf issue:generate ./requirements.md --title "Add OAuth2" --save',
        }),
      ])
    );
  });
});
