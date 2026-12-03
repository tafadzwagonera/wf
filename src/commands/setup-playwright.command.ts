import { Command, CommandRunner } from 'nest-commander';
import { Injectable } from '@nestjs/common';
import chalk from 'chalk';
import { reinstallPlaywright } from '../review/ui-probe-playwright-install';

@Injectable()
@Command({
  name: 'setup:playwright',
  description: 'Install the wf-owned Playwright and Chromium under ~/.wf/playwright for UI verification.',
})
export class SetupPlaywrightCommand extends CommandRunner {
  async run(): Promise<void> {
    const result = await reinstallPlaywright({
      onInstalling: version => console.log(chalk.gray(`Installing Playwright ${version} and Chromium into ~/.wf/playwright`)),
    });
    if (result.ok) {
      console.log(chalk.green(`Playwright ${result.version} is ready at ${result.playwrightRoot}`));
      return;
    }
    console.log(chalk.yellow(`Playwright was not installed: ${result.reason}`));
  }
}
