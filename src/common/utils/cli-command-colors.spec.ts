jest.mock('../presentation/theme', () => {
  const wrap = (label: string) => (value: string): string => `<${label}>${value}</${label}>`;
  return {
    ...jest.requireActual('../presentation/theme'),
    colors: {
      cyan: wrap('cyan'),
      yellow: wrap('yellow'),
      green: wrap('green'),
      gray: wrap('gray'),
    },
  };
});

import { formatCliCommand } from './cli-command-colors';

describe('formatCliCommand', () => {
  it('colors the wf binary, flags, and flag values', () => {
    expect(formatCliCommand('wf issue:generate ./requirements.md --title "Add OAuth2" --save')).toBe(
      '<cyan>wf</cyan> issue:generate ./requirements.md <yellow>--title</yellow> <green>"Add OAuth2"</green> <yellow>--save</yellow>'
    );
  });

  it('colors long flags and their following values', () => {
    expect(formatCliCommand('wf issue:pr PROJ-2971 --base main --dry-run')).toBe(
      '<cyan>wf</cyan> issue:pr PROJ-2971 <yellow>--base</yellow> <green>main</green> <yellow>--dry-run</yellow>'
    );
  });
});
