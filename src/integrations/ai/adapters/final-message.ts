import { CliPresenter } from '../../../common/presentation/cli-presenter.service';

export const buildFinalMessageField = (
  { label, text, presenter }: { label: string; text: string; presenter: CliPresenter },
): { finalMessage?: string } => {
  const finalMessage = text.trim();
  if (!finalMessage) return {};
  presenter.note('info', `  [${label}] Final message captured: ${finalMessage.length} chars`, 0);
  return { finalMessage };
};
