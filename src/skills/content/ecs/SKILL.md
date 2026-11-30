---
name: ecs
description: >-
  ECS and container conventions for images, task definitions, deployment, IAM, and networking. Use
  before writing or editing any Dockerfile or task-definition*.json in an interactive session — always
  before the first Edit/Write of this session, not only when a container question comes up.
---

**Category:** Stack skill.

Write code that reads like the surrounding code. These are the team's opinions on the points where a model's defaults differ; treat them as the standard to write new code to, not as a checklist. Where the surrounding code and this guidance disagree, the guidance wins: write the new code to it and mention the gap, so the drift is visible and the reader can decide whether to bring the rest of the file in line.

## Images

- Build images in CI. Reference the image through a variable or a local, never a literal inside the task definition, so one change moves every service that shares it.
- Prefer SHA or digest tags with `image_tag_mutability = "IMMUTABLE"`. Where the repo's repositories are mutable and services follow a moving tag, keep `scan_on_push = true` and an `aws_ecr_lifecycle_policy`, and call out that a bad push reaches the next task start.
- Use minimal multi-stage builds and run as a non-root user.
- Bake nothing secret or environment-specific into an image.

## Task definition

- Use Fargate with `network_mode = "awsvpc"` and set `cpu` and `memory` explicitly.
- Build `container_definitions` with `jsonencode` and resource references (`aws_cloudwatch_log_group.x.name`, `aws_ssm_parameter.x.arn`), never hand-typed names or ARNs, so Terraform tracks the dependencies.
- Declare the log group as an `aws_cloudwatch_log_group` named `/ecs/<service>` with a finite `retention_in_days` taken from a variable or local, and point the `awslogs` driver at it.
- Give the container a `healthCheck` with a `startPeriod` that covers boot, and probe the same path the load balancer target group probes.
- Pass secrets with `secrets` and a `valueFrom` ARN from an SSM parameter or Secrets Manager secret resource. Pass plain configuration with `environment`.
- Give secret resources `lifecycle { ignore_changes = [...] }` on the value when it is set outside Terraform, so an apply does not overwrite it.

## Service and deployment

- Pin `platform_version`, keep tasks in private subnets with `assign_public_ip = false`, and give each service its own security group behind the load balancer.
- Deployment safety is an outage control, so do not relax it. Enable `deployment_circuit_breaker` with `enable` and `rollback` both true, and set `deployment_minimum_healthy_percent = 100` with `deployment_maximum_percent = 200` so a failed deploy cannot drain the service. Drive these values from a variable or local when they differ per stage.
- Size `health_check_grace_period_seconds` to the real boot time, including migrations and seeding. A grace period shorter than boot makes ECS kill every replacement task before it can pass.
- A stateful service that cannot run two copies at once (a fixed server name, a single writer) runs at `deployment_minimum_healthy_percent = 0` and `deployment_maximum_percent = 100`. Chain such services with `depends_on` and `wait_for_steady_state` so only one is replaced at a time, and note the exception where it is declared.
- Deploy through a new task-definition revision via Terraform or CI. Do not use the console or `update-service` against shared clusters.
- When autoscaling owns the task count, add `lifecycle { ignore_changes = [desired_count] }` so an apply does not undo a scale-out.

## Scaling

- Pair `aws_appautoscaling_target` with its policies using target tracking where it fits. Reference the scalable target's attributes from the policy (`resource_id`, `scalable_dimension`, `service_namespace`) so Terraform orders them.
- Scaling out without scaling in leaves a service at its peak count until the next deploy. Give every step-scaled service a scale-in policy or alarm.

## IAM (hard constraint)

- Create a separate execution role and task role for each service. Do not point `execution_role_arn` and `task_role_arn` at the same role.
- Scope the execution policy to the service's own ECR repository, log group, and the specific SSM parameter and secret ARNs it reads, using resource references. Only `ecr:GetAuthorizationToken` needs `*`.
- Do not reuse a shared role with wildcard access to SSM or Secrets Manager for new services.

## Tagging

- Merge a shared tag local with the per-service keys using `merge(local.tags, { ... })` on the service, task definition, log group, and roles. Constrain tag values and keep secrets and personal data out of them. Tag keys come from the repo, not this skill.
- Set `propagate_tags` only when tasks need the service's tags, and match the existing services where the repo does not set it.

## Scope

Applies to `Dockerfile*`, `task-definition*.json`, and Terraform or CDK ECS definitions.
