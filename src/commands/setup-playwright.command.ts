import { Command, CommandRunner } from 'nest-commander';
import { Injectable, Optional } from '@nestjs/common';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { reinstallPlaywright } from '../review/ui-probe-playwright-install';

@Injectable()
@Command({
  name: 'setup:playwright',
  description: 'Install the wf-owned Playwright and Chromium under ~/.wf/playwright for UI verification.',
})
export class SetupPlaywrightCommand extends CommandRunner {
  constructor(@Optional() private readonly presenter: CliPresenter = new CliPresenter()) {
    super();
  }

  async run(): Promise<void> {
    const result = await reinstallPlaywright({
      onInstalling: version =>
        this.presenter.progress(`Installing Playwright ${version} and Chromium into ~/.wf/playwright`),
    });
    if (result.ok) {
      this.presenter.note('success', `Playwright ${result.version} is ready at ${result.playwrightRoot}`, 0);
      return;
    }
    this.presenter.note('warning', `Playwright was not installed: ${result.reason}`, 0);
  }
}
