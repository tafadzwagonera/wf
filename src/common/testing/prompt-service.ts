import type { PromptService } from '../presentation/prompt.service';

export type MockPromptService = jest.Mocked<Pick<PromptService, 'select' | 'confirm' | 'input' | 'checkbox' | 'editor'>>;

export const createMockPromptService = (): MockPromptService => ({
  select: jest.fn(),
  confirm: jest.fn(),
  input: jest.fn(),
  checkbox: jest.fn(),
  editor: jest.fn(),
});

export const asPromptService = (mock: MockPromptService): PromptService => mock as unknown as PromptService;

export const resetMockPromptService = (mock: MockPromptService): void => {
  for (const method of Object.values(mock)) method.mockReset();
};
