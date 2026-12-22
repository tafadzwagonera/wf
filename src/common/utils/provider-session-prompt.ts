import type { PromptService } from '../presentation/prompt.service';
import type { ProviderSessionCandidate, StageConfigFingerprint } from '../types/session.schema';

export type ProviderSessionSelection
  = { kind: 'latest'; providerSessionId: string; stage: string }
    | { kind: 'provided'; providerSessionId: string }
    | { kind: 'new' };

type ProviderSessionPromptOptions = {
  candidate: ProviderSessionCandidate | null;
  fingerprint: StageConfigFingerprint;
  interactive: boolean;
  promptService: PromptService;
  forcedChoice?: 'new' | 'latest';
};

type ProviderSessionChoice = 'latest' | 'provided' | 'new';

/**
 * Selects the provider session to use for a resumable stage.
 *
 * @param options - Candidate, configured backend, and interactivity details
 * @returns The selected provider-session action
 */
export const selectProviderSession = async (
  options: ProviderSessionPromptOptions
): Promise<ProviderSessionSelection> => {
  if (options.forcedChoice === 'new') return { kind: 'new' };
  if (options.forcedChoice === 'latest') return selectNonInteractiveProviderSession(options.candidate);
  if (!options.interactive) return selectNonInteractiveProviderSession(options.candidate);

  const selected = await promptForProviderSessionChoice(options);
  if (selected === 'latest' && options.candidate) return selectNonInteractiveProviderSession(options.candidate);
  if (selected === 'new') return { kind: 'new' };
  return promptForProvidedProviderSession(options.fingerprint, options.promptService);
};

const selectNonInteractiveProviderSession = (candidate: ProviderSessionCandidate | null): ProviderSessionSelection => {
  if (!candidate) return { kind: 'new' };
  return { kind: 'latest', providerSessionId: candidate.providerSessionId, stage: candidate.stage };
};

type ProviderSessionChoiceOption = { name: string; value: ProviderSessionChoice };

const createLatestChoice = (candidate: ProviderSessionCandidate | null): ProviderSessionChoiceOption[] => {
  if (!candidate) return [];
  return [{
    name: `Resume latest recorded session — ${candidate.stage}: ${candidate.providerSessionId}`,
    value: 'latest',
  }];
};

const createProviderSessionChoices = (options: ProviderSessionPromptOptions): ProviderSessionChoiceOption[] => {
  return [
    ...createLatestChoice(options.candidate),
    {
      name: `Use an existing ${options.fingerprint.provider}/${options.fingerprint.backend} session`,
      value: 'provided',
    },
    { name: 'Start a new session', value: 'new' },
  ];
};

const promptForProviderSessionChoice = async (
  options: ProviderSessionPromptOptions
): Promise<ProviderSessionChoice> => {
  const choices = createProviderSessionChoices(options);
  return options.promptService.select<ProviderSessionChoice>({
    message: 'Select provider session:',
    choices,
    default: options.candidate ? 'latest' : 'new',
  });
};

const promptForProvidedProviderSession = async (
  fingerprint: StageConfigFingerprint,
  promptService: PromptService
): Promise<ProviderSessionSelection> => {
  const providerSessionId = await promptService.input({
    message: `Enter ${fingerprint.provider}/${fingerprint.backend} session ID:`,
    default: '',
    validate: (value: string) => value.trim().length > 0 || 'Provider session ID is required',
  });
  return { kind: 'provided', providerSessionId: providerSessionId.trim() };
};
