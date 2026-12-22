import type { PlanStep, ResolutionPlan } from '../../common/types/ai.schema';
import type { NodeInfra, TestInfraContext } from '../../common/types/detection.schema';

const REPAIRABLE_FACTORY_PREFIX = 'createMock';
const MISPLACED_MOCK_FACTORY_PATTERN = /(?<![/\\])\bcreate([A-Z][A-Za-z0-9]*?)Mock\b(?!\.\w)/g;

const rewriteStep = (step: PlanStep): PlanStep => {
  const description = step.description.replaceAll(
    MISPLACED_MOCK_FACTORY_PATTERN,
    (identifier, name) => identifier.startsWith(REPAIRABLE_FACTORY_PREFIX) ? identifier : `${REPAIRABLE_FACTORY_PREFIX}${name}`,
  );
  return description === step.description ? step : { ...step, description };
};

export const repairMockFactoryPrefix = (
  plan: ResolutionPlan, testInfra: TestInfraContext | undefined
): ResolutionPlan => {
  const nodeInfra = testInfra?.ecosystems.find((ecosystem): ecosystem is NodeInfra => ecosystem.ecosystem === 'node');
  if (nodeInfra?.testPatterns?.mockFactoryPrefix !== REPAIRABLE_FACTORY_PREFIX) return plan;
  const steps = plan.steps.map(step => rewriteStep(step));
  if (steps.every((step, index) => step === plan.steps[index])) return plan;
  return { ...plan, steps };
};
