---
name: serverless
description: >-
  Serverless and Lambda deployment conventions for IaC, stages, permissions, and reliability. Use
  before writing or editing serverless.yml, serverless.yaml, serverless.ts, or template.yaml in an
  interactive session — always before the first Edit/Write of this session, not only when a deployment
  question comes up.
---

**Category:** Stack skill.

Write code that reads like the surrounding code. These are the team's opinions on the points where a model's defaults differ; treat them as the standard, not a checklist. Where the surrounding code disagrees with this guidance, follow the guidance and mention the gap, so the reader can decide whether to bring the rest of the file in line.

## Infrastructure

- Define everything in IaC. Isolate stages by account or by non-overlapping resource names.
- Pin the runtime and deploy-tool versions, and check the runtime against the current AWS supported list before choosing one.
- Set timeout and memory explicitly on each function, so neither falls back to a framework default.
- Give log groups a finite retention, so logs do not accrue cost forever, and define alarms as code.
- Bundle and tree-shake. Add provisioned concurrency only with a stated need, because it bills while idle.
- Before copying the `!GetAtt` short form, confirm the repo's template parser accepts it.

## Permissions and secrets (hard constraints)

- Give each function its own least-privilege role.
- Resolve secrets and configuration at deploy time from SSM or Secrets Manager. Never write literals into templates.
- Do not deploy to shared or production stages from a laptop, so every such deploy is reviewed and repeatable.

## Reliability

- Handlers must be idempotent because delivery is at-least-once. Attach a DLQ or on-failure destination to asynchronous invocations.

## Tagging

- Use the framework's tag mechanisms (`provider.tags`, `stackTags`) and map each stage to an allowed environment value.

## Scope

Applies to `serverless.yml|yaml|ts`, SAM `template.yaml`, and CDK Lambda definitions.
