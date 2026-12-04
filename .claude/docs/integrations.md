## API Authentication
Bitbucket/Jira use Basic Auth (`atlassian.bitbucket.apiToken`, `atlassian.jira.apiToken` in `wf.config.ts`). GitHub uses a personal access token (`github.token`, optional `github.baseUrl` for Enterprise, `github.defaultRepo` as `owner/repo`). Slack uses bot/user tokens (`slack.botToken`, `slack.userToken`). Check existing config before trying other auth approaches.
Jira defaults to legacy site URLs; set `atlassian.jira.legacyApiMode: false` for scoped gateway access, optionally set `atlassian.jira.cloudId`, or override the mode per run with `--jira-api-mode`.
