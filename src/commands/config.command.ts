import { Command, CommandRunner, SubCommand } from 'nest-commander';
import { Optional } from '@nestjs/common';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { colors } from '../common/presentation/theme';
import { ConfigService } from '@nestjs/config';
import { LoggerService } from '../common/logger/logger.service';
import { getWfLogDir, getWfStateDir } from '../common/utils/wf-paths';
import { ConfigCleanCommand } from './config-clean.command';
import { createRequire } from 'node:module';
import { lazyModuleKey, requireLazyModule } from '../bootstrap/lazy-module';
import { ValidationError } from '../common/utils/errors';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';

const moduleRequire = createRequire(__filename);

/**
 * Resolve the user config path on demand so help bootstrap does not load the
 * config loader module.
 *
 * @param cwd - Current working directory to search from
 * @returns The discovered config path, if present
 */
const discoverConfigPath = (cwd: string): string | null => {
  const { discoverWfConfigPath } = requireLazyModule(lazyModuleKey.wfConfigLoader, () => moduleRequire('../config/wf-config-loader'));
  return discoverWfConfigPath(cwd);
};

@SubCommand({
  name: 'get',
  description: 'Get a configuration value',
  arguments: '<key>',
})
export class ConfigGetCommand extends CommandRunner {
  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter(),
  ) {
    super();
  }

  async run(passedParams: string[]): Promise<void> {
    await executeAsyncWithCatch({
      fn: async () => {
        const key = passedParams[0];

        if (!key) {
          throw new ValidationError('Configuration key is required');
        }

        const value = this.configService.get(key);

        if (value === undefined) {
          this.presenter.note('warning', `Configuration key "${key}" not found`, 0);
        } else {
          this.presenter.printValue(`${colors.bold(key + ':')} ${colors.cyan(String(value))}`);
        }
      },
    });
  }
}

@SubCommand({
  name: 'set',
  description: 'Set a configuration value',
  arguments: '<key> <value>',
})
export class ConfigSetCommand extends CommandRunner {
  constructor(@Optional() private readonly presenter: CliPresenter = new CliPresenter()) {
    super();
  }

  async run(passedParams: string[]): Promise<void> {
    await executeAsyncWithCatch({
      fn: async () => {
        const [key, value] = passedParams;

        if (!key || !value) {
          throw new ValidationError('Both key and value are required');
        }

        const configPath = discoverConfigPath(process.cwd());

        this.presenter.note('warning', '\n⚠  wf config set is advisory. Update your wf.config.* file manually.\n', 0);
        this.presenter.progress(
          `Resolved config file: ${configPath ?? 'none found. Create wf.config.js, wf.config.mjs, wf.config.ts, wf.config.mts, wf.config.yaml, or wf.config.yml.'}`,
        );
        this.presenter.progress('Suggested update:');
        this.presenter.accent(`${key}: ${value}\n`);
      },
    });
  }
}

@SubCommand({
  name: 'list',
  description: 'List all configuration values',
})
export class ConfigListCommand extends CommandRunner {
  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter(),
  ) {
    super();
  }

  async run(): Promise<void> {
    this.presenter.accent(colors.bold('\n⚙️  Configuration\n'));
    const config = this.buildConfigSections();
    this.printConfigSections(config);
  }

  private buildConfigSections(): Record<string, Record<string, any>> {
    return {
      'AI Settings': this.buildAiSection(),
      'Atlassian Settings': this.buildAtlassianSection(),
      'GitHub Settings': this.buildGitHubSection(),
      'Git Settings': this.buildGitSection(),
      'System Settings': this.buildSystemSection(),
    };
  }

  private buildAiSection(): Record<string, any> {
    return {
      'ai.provider': this.configService.get('ai.provider'),
      'ai.model': this.configService.get('ai.model'),
      'ai.apiKey': this.maskSecret(this.configService.get('ai.apiKey')),
    };
  }

  private buildAtlassianSection(): Record<string, any> {
    return {
      'atlassian.baseUrl': this.configService.get('atlassian.baseUrl'),
      'atlassian.email': this.configService.get('atlassian.email'),
      'atlassian.apiToken': this.maskSecret(this.configService.get('atlassian.apiToken')),
      'atlassian.jira.defaultProject': this.configService.get('atlassian.jira.defaultProject'),
      'atlassian.jira.legacyApiMode': this.configService.get('atlassian.jira.legacyApiMode'),
      'atlassian.jira.cloudId': this.configService.get('atlassian.jira.cloudId'),
      'atlassian.bitbucket.workspace': this.configService.get('atlassian.bitbucket.workspace'),
      'atlassian.bitbucket.apiToken': this.maskSecret(this.configService.get('atlassian.bitbucket.apiToken')),
    };
  }

  private buildGitHubSection(): Record<string, any> {
    return {
      'github.defaultRepo': this.configService.get('github.defaultRepo'),
      'github.baseUrl': this.configService.get('github.baseUrl'),
      'github.token': this.maskSecret(this.configService.get('github.token')),
    };
  }

  private buildGitSection(): Record<string, any> {
    return {
      'git.commitFormat': this.configService.get('git.commitFormat'),
      'git.branchNamePattern': this.configService.get('git.branchNamePattern'),
      'git.branchPrefixMapping': JSON.stringify(this.configService.get('git.branchPrefixMapping')),
    };
  }

  private buildSystemSection(): Record<string, any> {
    return {
      'state.directory': getWfStateDir(),
      'logging.directory': getWfLogDir(),
      'logging.level': this.configService.get('logging.level'),
    };
  }

  private printConfigSections(config: Record<string, Record<string, any>>): void {
    for (const [section, values] of Object.entries(config)) {
      this.presenter.section(section);
      for (const [key, value] of Object.entries(values)) {
        const shown = colors.cyan(String(value || colors.gray('(not set)')));
        this.presenter.printValue(`${colors.gray(`  ${key}:`)} ${shown}`);
      }
      this.presenter.blank();
    }
  }

  private maskSecret(value?: string): string {
    if (!value) return '';
    if (value.length <= 8) return '****';
    return value.substring(0, 4) + '****' + value.substring(value.length - 4);
  }
}

@Command({
  name: 'config',
  description: 'Configure agent settings',
  options: { isDefault: false },
  subCommands: [ConfigGetCommand, ConfigSetCommand, ConfigListCommand, ConfigCleanCommand],
})
export class ConfigCommand extends CommandRunner {
  constructor(
    private readonly _configService: ConfigService,
    private readonly _logger: LoggerService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter(),
  ) {
    super();
  }

  async run(): Promise<void> {
    this.presenter.note('warning', '\nUsage: wf config <subcommand> [args]', 0);
    this.presenter.blank();
    this.presenter.heading('Subcommands:');
    this.presenter.progress('  get <key>        Get configuration value');
    this.presenter.progress('  set <key> <val>  Set configuration value');
    this.presenter.progress('  list             List all configuration');
    this.presenter.progress('  clean            Delete session state files');
    this.presenter.blank();
    this.presenter.heading('Examples:');
    this.presenter.progress('  wf config get atlassian.baseUrl');
    this.presenter.progress('  wf config set atlassian.email user@example.com');
    this.presenter.progress('  wf config list\n');
  }
}
