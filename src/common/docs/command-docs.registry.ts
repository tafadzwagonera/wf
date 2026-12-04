export interface CommandDocs {
  summary: string;
  examples: { command: string; comment?: string }[];
}

export const COMMAND_DOCS = {
  issue: {
    summary: 'Complete workflow: fetch, plan, implement, review, and commit.',
    examples: [
      {
        comment: 'Run full workflow from fetch',
        command: 'wf issue -k PROJ-2971 --from fetch --action fix',
      },
      {
        comment: 'Resume from implement stage',
        command: 'wf issue -k PROJ-2971 --from implement --action fix --tracker jira',
      },
      {
        comment: 'Run the workflow from a custom markdown plan source (--from defaults to plan)',
        command: 'wf issue -c bar.md --action fix',
      },
      {
        comment: 'Locate the custom source in the first repo only; the other repos stay execution context',
        command: 'wf issue -c bar.md --action fix --repos repo-a repo-b',
      },
      {
        comment: 'Resume from a hashed plan artifact without --action (--from defaults to implement)',
        command: 'wf issue 2026-05-04-1a2b3c4d-fix-plan.json --to review',
      },
      {
        comment: 'Resume a saved workflow session without restating source flags',
        command: 'wf issue --session-id 550e8400-e29b-41d4-a716-446655440000',
      },
      {
        comment: 'Inject local design screenshots during plan generation (stored in the plan artifact, re-read at implement and review) and turn on the advisory design conformance check',
        command: 'wf issue -k PROJ-2971 --from fetch --action feature --ui-design-screenshots hero.png card.webp',
      },
    ],
  },
  'issue:plan': {
    summary: 'Plan ticket implementation from a local artifact or repo-scoped custom artifact.',
    examples: [
      {
        comment: 'Create a custom feature plan from a markdown artifact',
        command: 'wf issue:plan --action feature --custom-plan bar.md',
      },
      {
        comment: 'Prefer the repo-scoped custom artifact when a repo is supplied (only the first --repos value is used with --custom-plan)',
        command: 'wf issue:plan --action feature --custom-plan bar.md --repos repo-a',
      },
      {
        comment: 'Plan a fix for a ticket',
        command: 'wf issue:plan -k PROJ-2971 --action fix',
      },
      {
        comment: 'Plan against a repo so prior plan artifacts feed plan correlation',
        command: 'wf issue:plan -k PROJ-2971 --action fix --repos repo-a',
      },
      {
        comment: 'From a repo inside a repos dir the current directory is the anchor; --repos adds secondary repos',
        command: 'cd ~/Projects/repo-a && wf issue:plan -k PROJ-2971 --action fix --repos repo-b',
      },
      {
        comment: 'Force re-fetch before planning',
        command: 'wf issue:plan -k PROJ-2971 --action fix --force --tracker jira',
      },
      {
        comment: 'Extract Figma links from ticket and store in plan manifest',
        command: 'wf issue:plan -k PROJ-2971 --action fix --figma',
      },
      {
        comment: 'Inject local design screenshots during planning (no-arg: scans ~/.wf/<repo>/<ticketKey>/)',
        command: 'wf issue:plan -k PROJ-2971 --action fix --ui-design-screenshots',
      },
      {
        comment: 'Inject explicit screenshots; paths stored in plan artifact and re-read at review time',
        command: 'wf issue:plan -k PROJ-2971 --action fix --ui-design-screenshots hero.png card.webp',
      },
      {
        comment: 'Print what the detectors concluded about the repo (read-only; no --action, ticket fetch or plan artifact)',
        command: 'wf issue:plan --detect',
      },
      {
        comment: 'Save the package manager and conventions report as JSON to ~/.wf/repo-a/<YYYY-MM-DD>-detect.json',
        command: 'cd ~/Projects/repo-a && wf issue:plan --detect pm repo-conventions --save -f json',
      },
      {
        comment: 'Write the detection report to an explicit file instead (cannot be combined with --save)',
        command: 'wf issue:plan --detect test-infra --output /tmp/test-infra.md',
      },
    ],
  },
  'issue:fetch': {
    summary: 'Fetch ticket description from a tracker.',
    examples: [
      {
        comment: 'Use a scoped Jira token for this run',
        command: 'wf issue:fetch PROJ-2971 --jira-api-mode scoped',
      },
      {
        comment: 'Fetch ticket from primary tracker',
        command: 'wf issue:fetch PROJ-2971',
      },
      {
        comment: 'Specify tracker and format',
        command: 'wf issue:fetch PROJ-2971 --tracker jira --format md',
      },
    ],
  },
  'issue:implement': {
    summary: 'Carry out an implementation plan from a ticket-backed, hashed, or custom plan artifact.',
    examples: [
      {
        comment: 'Implement from a ticket key',
        command: 'wf issue:implement -k PROJ-123',
      },
      {
        comment: 'Implement from a hashed plan artifact',
        command: 'wf issue:implement 2026-05-04-1a2b3c4d-fix-plan.json',
      },
      {
        comment: 'Implement across multiple repos',
        command: 'wf issue:implement -k PROJ-123 --repos my-repo',
      },
      {
        comment: 'Suppress interactive branch prompts',
        command: 'wf issue:implement -k PROJ-123 --silent',
      },
      {
        comment: 'Work directly on the current branch',
        command: 'wf issue:implement -k PROJ-123 --no-branch',
      },
      {
        comment: 'Preview changes without running the agent',
        command: 'wf issue:implement -k PROJ-123 --dry-run',
      },
      {
        comment: 'Implement with Figma REST API design context from the plan manifest',
        command: 'wf issue:implement -k PROJ-123 --figma',
      },
      {
        comment: 'Force the cheaper mechanical model for a repetitive change',
        command: 'wf issue:implement -k PROJ-123 --model-routing mechanical',
      },
    ],
  },
  'issue:review': {
    summary: 'AI-powered code review of local changes, ticket-associated pull requests, or PR diffs.',
    examples: [
      {
        comment: 'Review current repo changes',
        command: 'wf issue:review',
      },
      {
        comment: 'Replace the default review guidelines while keeping ticket context and Sonar findings',
        command: 'wf issue:review --ticket-key PROJ-2971 --replace-criteria review-guidelines.md --sonar',
      },
      {
        comment: 'Append team-specific guidelines onto the default review rubric instead of replacing it',
        command: 'wf issue:review --ticket-key PROJ-2971 --criteria review-guidelines.md',
      },
      {
        comment: 'Review repo-a with repo-b as read-only context, so a change that breaks a consumer in repo-b is seen',
        command: 'wf issue:review -r repo-a repo-b',
      },
      {
        comment: 'Review a ticket and its associated pull requests for the anchor repo, with another repo as context',
        command: 'wf issue:review --ticket-key PROJ-2971 --tracker jira --repos repo-a repo-b',
      },
      {
        comment: 'Force re-review a ticket in the anchor repo, ignoring cached artifacts',
        command: 'wf issue:review --ticket-key PROJ-2971 --force --tracker jira -r repo-a',
      },
      {
        comment: 'Review a pull request and post review comments with diff-aligned inline anchors',
        command: 'wf issue:review https://bitbucket.org/workspace/repo/pull-requests/160 --comment',
      },
      {
        comment: 'Review a GitHub pull request and post inline review comments',
        command: 'wf issue:review https://github.com/owner/repo/pull/42 --comment',
      },
      {
        comment: 'Review ticket changes with SonarQube and continue on recoverable failures',
        command: 'wf issue:review --ticket-key PROJ-2971 --sonar',
      },
      {
        comment: 'Run only the SonarQube scan and save findings without invoking AI review',
        command: 'wf issue:review --sonar-only -k PROJ-2971 -o sonar-findings.txt',
      },
      {
        comment: 'Sonar-review a chained implement→review run, recovering the source branch from that session',
        command: 'wf issue:review --ticket-key PROJ-2971 --session-id cd336cb2-2c5c-4856-9154-5e397bab1ad6 --sonar',
      },
      {
        comment: 'Skip pre-review verification (lint, typecheck, test) in the target repository',
        command: 'wf issue:review --ticket-key PROJ-2971 --skip-verification',
      },
      {
        comment: 'Save the review and structured verification results as JSON',
        command: 'wf issue:review --ticket-key PROJ-2971 --format json --output review.json',
      },
      {
        comment:
          'Resume a provider-backed review session; CLI review sends a human-readable epilogue after parsing the JSON review',
        command: 'wf issue:review --ticket-key PROJ-2971 --session-id 0a075b56-9a9f-4ce0-98c7-c3a49839c084 -r repo-b',
      },
      {
        comment: 'Review with Figma design conformance context fetched from the plan manifest',
        command: 'wf issue:review --ticket-key PROJ-2971 --figma',
      },
      {
        comment: 'Check UI changes in a browser during review; needs backend cli in wf.config, and the dev server is inferred from package.json',
        command: 'wf issue:review --ticket-key PROJ-2971 -r app --verify-ui',
      },
      {
        comment: 'Override plan manifest Figma links with explicit frame URLs',
        command: 'wf issue:review --ticket-key PROJ-2971 --figma https://figma.com/design/abc/Page?node-id=1-1',
      },
    ],
  },
  'issue:create': {
    summary: 'Create tickets from standardized input (file or stdin); Jira live runs enforce the ADF safety gate.',
    examples: [
      {
        comment: 'Create ticket from JSON on primary tracker',
        command: 'wf issue:create ticket.json',
      },
      {
        comment: 'Create on a specific tracker and override the Jira project',
        command: 'wf issue:create ticket.md --tracker jira --ticket-project PROJ --type story',
      },
      {
        comment: 'Create Jira ticket with project-specific priority resolution',
        command: 'wf issue:create ticket.md --tracker jira --ticket-project PROJ --priority medium',
      },
      {
        comment:
          'Dry-run a repo-scoped generated Jira artifact to inspect the ADF safety verdict before creation',
        command:
          'wf issue:create 2026-05-12-d38b5be9-ticket-description.md --ticket-project PROJ -r service-b --dry-run',
      },
      {
        comment:
          'Live smoke-test a Jira description update using a generated artifact; --live requires --confirm-live-update and shows a y/N prompt before the PUT',
        command:
          'yarn test:manual issue-update-jira-adf.smoke PROJ-3092 --description-file /Users/{username}/.wf/service-b/jira/2026-05-13-3d6f5adb-ticket-description.md --live --confirm-live-update',
      },
    ],
  },
  'issue:generate': {
    summary: 'Generate ticket descriptions from local files, repo-scoped artifacts via --repos, URLs, or ticket keys.',
    examples: [
      {
        comment: 'Generate ticket from a URL',
        command: 'wf issue:generate https://example.com/spec',
      },
      {
        comment: 'Generate from a tracker browse URL (fetches via REST API, not HTML)',
        command: 'wf issue:generate https://example.atlassian.net/browse/PROJ-3371 --type bug -r service-a',
      },
      {
        comment: 'Generate from a Slack thread permalink with query params',
        command:
          'wf issue:generate "https://workspace.slack.com/archives/C0123456789/p1700000000000000?thread_ts=1700000000.000000&cid=C0123456789"',
      },
      {
        comment: 'Generate from a repo-scoped artifact (requires -r, --repos)',
        command: 'wf issue:generate dummy-feature.md -r repo',
      },
      {
        comment: 'Generate with repo context so prior plan artifacts inform plan correlation',
        command: 'wf issue:generate ./requirements.md -r repo --save',
      },
      {
        comment: 'Generate with multiple repos so repo conventions, formatter rules, and git hooks are compared across checkouts',
        command: 'wf issue:generate ./requirements.md -r primary-repo secondary-repo --save',
      },
      {
        comment: 'Save with overridden title',
        command: 'wf issue:generate ./requirements.md --title "Add OAuth2" --save',
      },
      {
        comment: 'Silent mode: pipe generated ticket directly into issue:create',
        command: 'wf issue:generate ./spec.md -s | wf issue:create',
      },
      {
        comment: 'Silent mode: pipe saved artifact path to issue:create',
        command: 'wf issue:generate ./spec.md --save --silent | xargs wf issue:create',
      },
    ],
  },
  'issue:pr': {
    summary: 'Create a pull request from a plan artifact (auto-detects ticket from branch).',
    examples: [
      {
        comment: "Create a PR from the ticket's plan, resolved via its artifact manifest",
        command: 'wf issue:pr PROJ-2971',
      },
      {
        comment: 'Narrow to the fix plan when the ticket has plans for more than one action',
        command: 'wf issue:pr PROJ-2971 --action fix',
      },
      {
        comment: 'Dry-run to preview PR title and body',
        command: 'wf issue:pr PROJ-2971 --dry-run',
      },
    ],
  },
  'issue:commit': {
    summary: 'Create a git commit with an AI-generated message.',
    examples: [
      {
        comment: 'AI-generated commit message',
        command: 'wf issue:commit -k PROJ-2971',
      },
      {
        comment: 'Run from source with conventional commits enabled',
        command: 'yarn start issue:commit --conventional',
      },
      {
        comment: 'Force conventional format',
        command: 'wf issue:commit -k PROJ-2971 --conventional --tracker jira',
      },
      {
        comment: 'Use the review artifact of a custom plan file',
        command: 'wf issue:commit --source plan.md',
      },
      {
        comment: 'Use the review artifact of a ticket',
        command: 'wf issue:commit --source PROJ-2971',
      },
      {
        comment: 'Use the review artifact of a custom plan resolved via its manifest name',
        command: 'wf issue:commit --source 2026-10-19-reviewer-country-filter',
      },
    ],
  },
  'issue:generate:lookup': {
    summary: 'Lookup the original source list for a generated ticket artifact hash.',
    examples: [
      {
        comment: 'Look up the sources for a generated artifact hash',
        command: 'wf issue:generate:lookup 1a2b3c4d',
      },
    ],
  },
  'setup:playwright': {
    summary: 'Install the wf-owned Playwright and Chromium under ~/.wf/playwright for UI verification.',
    examples: [
      {
        comment: 'Install or repair Playwright and Chromium (needs node and npm on PATH)',
        command: 'wf setup:playwright',
      },
    ],
  },
} satisfies Record<string, CommandDocs>;
