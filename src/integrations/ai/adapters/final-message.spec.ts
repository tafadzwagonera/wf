import { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { buildFinalMessageField } from './final-message';

describe('buildFinalMessageField', () => {
  const mockPresenter = { note: jest.fn() };
  const presenter = mockPresenter as unknown as CliPresenter;

  afterEach(() => {
    jest.restoreAllMocks();
    mockPresenter.note.mockReset();
  });

  it('returns the trimmed text as finalMessage', () => {
    const result = buildFinalMessageField({ label: 'codex-cli', text: '  done \n', presenter });

    expect(result).toEqual({ finalMessage: 'done' });
  });

  it('returns an empty object for whitespace-only text', () => {
    const result = buildFinalMessageField({ label: 'codex-cli', text: '   ', presenter });

    expect(result).toEqual({});
    expect(mockPresenter.note).not.toHaveBeenCalled();
  });

  it('logs only the message length', () => {
    buildFinalMessageField({ label: 'codex-cli', text: '  done \n', presenter });

    expect(mockPresenter.note).toHaveBeenCalledTimes(1);
    expect(mockPresenter.note.mock.calls[0]).toEqual(['info', '  [codex-cli] Final message captured: 4 chars', 0]);
  });
});
