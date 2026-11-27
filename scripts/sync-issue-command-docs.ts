#!/usr/bin/env ts-node
import * as fs from 'fs';
import * as path from 'path';
import { getCommandHelpCatalog } from '../src/bootstrap/help-catalog-parser';
import {
  hasReadmeCommandDocDrift,
  synchronizeReadmeCommandDocs,
} from '../src/bootstrap/issue-command-docs';

const repoRoot = path.join(__dirname, '..');
const commandDocsPath = path.join(repoRoot, 'docs', 'commands.md');
const commandsDir = path.join(repoRoot, 'src', 'commands');
const checkOnly = process.argv.includes('--check');

const readmeContent = fs.readFileSync(commandDocsPath, 'utf8');
const catalog = getCommandHelpCatalog(commandsDir);
const nextReadmeContent = synchronizeReadmeCommandDocs(readmeContent, catalog);

if (checkOnly) {
  if (hasReadmeCommandDocDrift(readmeContent, catalog)) {
    console.error(
      'Command docs in docs/commands.md are stale. Run `yarn sync:docs` and commit the changes.',
    );
    process.exit(1);
  }

  console.log('Command docs are in sync.');
  process.exit(0);
}

if (nextReadmeContent !== readmeContent) {
  fs.writeFileSync(commandDocsPath, nextReadmeContent, 'utf8');
  console.log(`Synchronized issue command docs in ${commandDocsPath}`);
} else {
  console.log('Command docs already up to date.');
}
