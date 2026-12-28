import { runPlanDetection } from './issue-plan-detect';
import { gatherPlanCorrelation } from '../common/utils/detect-prior-plans';
import type { PlanCorrelationDiscovery } from '../common/utils/detect-prior-plans';

jest.mock('../common/utils/detect-prior-plans', () => ({
  ...jest.requireActual('../common/utils/detect-prior-plans'),
  gatherPlanCorrelation: jest.fn(),
}));

const mockGatherPlanCorrelation = gatherPlanCorrelation as jest.MockedFunction<typeof gatherPlanCorrelation>;

const createMockDiscovery = (): PlanCorrelationDiscovery => ({
  priorPlans: {
    repoName: 'shop',
    plans: [{
      title: 'Plan', summary: 'Flip the market', filename: 'plan.md', artifactPath: '/tmp/plan.md',
      keywords: [], action: 'feature', ticketKey: null,
    }],
  },
  planCorrelation: { repoName: 'shop', matches: [] },
});

const renderPriorPlans = (ticketText?: string): string =>
  runPlanDetection({ kinds: ['prior-plans'], repoDir: '/repos/shop', format: 'md', ticketText }).rendered;

describe('runPlanDetection prior-plans heading', () => {
  beforeEach(() => {
    mockGatherPlanCorrelation.mockReturnValue(createMockDiscovery());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('labels the list as recent plans when no ticket text was given', () => {
    const rendered = renderPriorPlans();

    expect(rendered).toContain('Recent prior plans (shop):');
    expect(rendered).not.toContain('Related prior plans');
    expect(mockGatherPlanCorrelation).toHaveBeenCalledWith('', '/repos/shop');
  });

  it('keeps the related heading when ticket text was given', () => {
    const rendered = renderPriorPlans('Fix the price formatter');

    expect(rendered).toContain('Related prior plans (shop):');
    expect(rendered).not.toContain('Recent prior plans');
    expect(mockGatherPlanCorrelation).toHaveBeenCalledWith('Fix the price formatter', '/repos/shop');
  });
});
