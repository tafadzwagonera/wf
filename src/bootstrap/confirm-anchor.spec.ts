import { confirmAnchor } from './confirm-anchor';
import { lazyModuleKey, registerLazyModule } from './lazy-module';

describe('confirmAnchor', () => {
  const mockConfirm = jest.fn();

  beforeEach(() => {
    registerLazyModule(lazyModuleKey.promptService, {
      PromptService: class {
        confirm = mockConfirm;
      },
      questionMarkPrefix: '?',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    mockConfirm.mockReset();
  });

  it('asks through the registered prompt service so the bundled binary never resolves a relative path', async () => {
    mockConfirm.mockResolvedValueOnce(true);

    const result = await confirmAnchor('Is api the anchor repository?');

    expect(result).toBe(true);
    expect(mockConfirm).toHaveBeenCalledTimes(1);
    expect(mockConfirm.mock.calls[0][0]).toEqual({
      message: 'Is api the anchor repository?', default: true, prefix: '?',
    });
  });
});
