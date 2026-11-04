---
name: ecs
description: ECS and container conventions for images, task definitions, deployment, IAM, and networking.
---

**Category:** Stack skill.

The existing codebase is the reference. Match its layout, naming, and idiom for the area you are touching. Where the code and any written guidance disagree, follow the code and mention the gap. The sections below describe the standard new code is held to when the surrounding code gives no clearer lead.

## Images

- Build images in CI and tag them by commit SHA or digest. Never rely on a mutable tag such as `latest`.
- Enable ECR scan-on-push, tag immutability, and a lifecycle policy.
- Use minimal multi-stage builds and run as a non-root user.
- Bake nothing secret or environment-specific into an image.

## Task and service

- Set `cpu` and `memory` explicitly and pin the platform version.
- Deploy through a new task-definition revision via IaC or CI. Do not use the console or `update-service` against shared clusters.
- Enable the deployment circuit breaker with rollback, plus container and target-group health checks.
- Pass secrets through `secrets` and plain configuration through `environment`.
- Run tasks in private subnets behind an ALB, scale with target tracking, and give log groups a finite retention.

## IAM (hard constraint)

- Use separate task and execution roles, each with least privilege and no wildcard actions or resources.

## Tagging

- Apply tags at the highest level that is inherited and set `propagateTags`. Constrain tag values and keep secrets and personal data out of them. Tag keys come from the repo, not this skill.

## Scope

Applies to `Dockerfile*`, `task-definition*.json`, and CDK or Terraform ECS definitions.
