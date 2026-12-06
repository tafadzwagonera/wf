import { Test } from '@nestjs/testing';
import inquirer from 'inquirer';
import { PromptService } from './prompt.service';

jest.mock('inquirer');

const mockPrompt = inquirer.prompt as unknown as jest.Mock;

const questionAt = (callIndex: number): Record<string, unknown> => mockPrompt.mock.calls[callIndex][0][0];

describe('PromptService', () => {
  let service: PromptService;

  beforeEach(async () => {
    const module = await Test.createTestingModule({ providers: [PromptService] }).compile();
    service = module.get(PromptService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    mockPrompt.mockReset();
  });

  it('asks a list question and returns the chosen value', async () => {
    mockPrompt.mockResolvedValueOnce({ answer: 'stay' });
    const choices = [{ name: 'Create', value: 'create' }, { name: 'Stay', value: 'stay' }];

    const result = await service.select({ message: 'Branch workflow:', choices, default: 'create' });

    expect(result).toBe('stay');
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(questionAt(0)).toMatchObject({
      type: 'list', name: 'answer', message: 'Branch workflow:', prefix: ' ', choices, default: 'create',
    });
  });

  it('asks a confirm question and returns a boolean', async () => {
    mockPrompt.mockResolvedValueOnce({ answer: true });

    const result = await service.confirm({ message: 'Pull latest?', default: false });

    expect(result).toBe(true);
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(questionAt(0)).toMatchObject({
      type: 'confirm', name: 'answer', message: 'Pull latest?', prefix: ' ', default: false,
    });
  });

  it('asks an input question and passes the validator through untouched', async () => {
    mockPrompt.mockResolvedValueOnce({ answer: 'feature/x' });
    const validate = (value: string): true | string => value.length > 0 || 'required';

    const result = await service.input({ message: 'Enter branch name:', default: 'main', validate });

    expect(result).toBe('feature/x');
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(questionAt(0)).toMatchObject({ type: 'input', message: 'Enter branch name:', prefix: ' ', default: 'main' });
    expect(questionAt(0).validate).toBe(validate);
    expect((questionAt(0).validate as typeof validate)('')).toBe('required');
  });

  it('asks a checkbox question and returns the selected values', async () => {
    mockPrompt.mockResolvedValueOnce({ answer: ['a.ts'] });
    const choices = [{ name: 'a', value: 'a.ts' }, { name: 'b', value: 'b.ts' }];
    const validate = (selected: string[]): true | string => selected.length > 0 || 'pick one';

    const result = await service.checkbox({ message: 'Select files:', choices, validate });

    expect(result).toEqual(['a.ts']);
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(questionAt(0)).toMatchObject({ type: 'checkbox', message: 'Select files:', prefix: ' ', choices });
    expect(questionAt(0).validate).toBe(validate);
  });

  it('asks an editor question and returns the edited text', async () => {
    mockPrompt.mockResolvedValueOnce({ answer: 'edited message' });

    const result = await service.editor({ message: 'Edit the message:', default: 'draft' });

    expect(result).toBe('edited message');
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(questionAt(0)).toMatchObject({ type: 'editor', message: 'Edit the message:', prefix: ' ', default: 'draft' });
  });

  it('passes defaults and validators through for every prompt type', async () => {
    mockPrompt.mockResolvedValue({ answer: undefined });
    const validateText = (value: string): true | string => value.length > 0 || 'text';
    const validateFlag = (value: boolean): true | string => value || 'flag';
    const validateChoice = (value: string): true | string => value.length > 0 || 'choice';
    const validateMany = (value: string[]): true | string => value.length > 0 || 'many';
    const choices = [{ name: 'A', value: 'a' }];

    await service.select({ message: 's', choices, default: 'a', validate: validateChoice });
    await service.confirm({ message: 'c', default: true, validate: validateFlag });
    await service.editor({ message: 'e', default: 'draft', validate: validateText });
    await service.checkbox({ message: 'k', choices, default: ['a'], validate: validateMany });

    expect(mockPrompt).toHaveBeenCalledTimes(4);
    expect(questionAt(0)).toMatchObject({ type: 'list', default: 'a', validate: validateChoice });
    expect(questionAt(1)).toMatchObject({ type: 'confirm', default: true, validate: validateFlag });
    expect(questionAt(2)).toMatchObject({ type: 'editor', default: 'draft', validate: validateText });
    expect(questionAt(3)).toMatchObject({ type: 'checkbox', default: ['a'], validate: validateMany });
    expect((questionAt(2).validate as typeof validateText)('')).toBe('text');
  });

  it('uses the prefix given by the caller instead of the blank default', async () => {
    mockPrompt.mockResolvedValueOnce({ answer: 'yes' });

    await service.input({ message: 'Link:', prefix: '?' });

    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(questionAt(0)).toMatchObject({ prefix: '?' });
  });

  it('lets a cancelled prompt reject to the caller unchanged', async () => {
    const cancelled = new Error('User force closed the prompt');
    mockPrompt.mockRejectedValueOnce(cancelled);

    await expect(service.confirm({ message: 'Continue?' })).rejects.toBe(cancelled);

    expect(mockPrompt).toHaveBeenCalledTimes(1);
  });
});
