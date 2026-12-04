import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { of, throwError } from 'rxjs';
import { JiraService } from './jira.service';
import { LoggerService } from '../../common/logger/logger.service';
import { JiraApiError } from '../../common/utils/errors';
import { IssueTrackerConfigService } from '../issue-trackers/issue-tracker-config.service';
import { WIKI_MARKUP_FIXTURES, PROSE_REFERENCE_FIXTURES } from './wiki-markup-fixtures';
import { resetJiraApiModeOverride, setJiraApiModeOverride } from './jira-api-mode-override';

describe('JiraService', () => {
  let service: JiraService;
  let httpService: HttpService;
  let configService: ConfigService;

  /**
   * Flatten ADF nodes so tests can assert the actual payload shape without
   * coupling to every surrounding block.
   *
   * @param node - ADF node, array, or primitive value to inspect
   * @returns A flat list of object nodes found in the input
   */
  const collectAdfNodes = (node: unknown): Array<Record<string, any>> => {
    if (!node || typeof node !== 'object') {
      return [];
    }

    if (Array.isArray(node)) {
      return node.flatMap(collectAdfNodes);
    }

    const objectNode = node as Record<string, any>;
    return [objectNode, ...Object.values(objectNode).flatMap(value => collectAdfNodes(value))];
  };

  const mockConfigService = {
    get: jest.fn((key: string) => {
      const config: Record<string, any> = {
        'atlassian.baseUrl': 'https://test.atlassian.net',
        'atlassian.email': 'test@example.com',
        'atlassian.apiToken': 'test-token',
        'atlassian.jira.defaultProject': 'TEST',
      };
      return config[key];
    }),
  };
  const defaultMockGet = mockConfigService.get.getMockImplementation();

  const mockHttpService = {
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
  };

  const mockLoggerService = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    success: jest.fn(),
  };

  const mockIssueTrackerConfigService = {
    isTrackerEnabled: jest.fn().mockReturnValue(true),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        JiraService,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: HttpService, useValue: mockHttpService },
        { provide: LoggerService, useValue: mockLoggerService },
        {
          provide: IssueTrackerConfigService,
          useValue: mockIssueTrackerConfigService,
        },
      ],
    }).compile();

    service = module.get<JiraService>(JiraService);
    httpService = module.get<HttpService>(HttpService);
    configService = module.get<ConfigService>(ConfigService);
  });

  afterEach(() => {
    resetJiraApiModeOverride();
    mockConfigService.get.mockImplementation(defaultMockGet);
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it.each([
    [true, 'scoped', 'https://api.atlassian.com/ex/jira/cloud-1'],
    [false, 'legacy', 'https://test.atlassian.net'],
    [true, undefined, 'https://test.atlassian.net'],
    [false, undefined, 'https://api.atlassian.com/ex/jira/cloud-1'],
  ] as const)('uses the requested mode over config %s and override %s', async (legacy, override, baseUrl) => {
    mockConfigService.get.mockImplementation((key: string) => {
      if (key === 'atlassian.jira.legacyApiMode') return legacy;
      if (key === 'atlassian.jira.cloudId') return 'cloud-1';
      return defaultMockGet?.(key);
    });
    mockConfigService.get.mockClear();
    setJiraApiModeOverride(override);
    mockHttpService.get.mockReturnValue(of({ data: [{ id: '1', name: 'High' }] }));
    await expect(service.resolveValidPriorityName('High')).resolves.toBe('High');
    expect(mockHttpService.get).toHaveBeenCalledTimes(1);
    expect(mockHttpService.get.mock.calls[0]).toEqual([
      `${baseUrl}/rest/api/3/priority`,
      { headers: { Authorization: 'Basic dGVzdEBleGFtcGxlLmNvbTp0ZXN0LXRva2Vu',
        'Content-Type': 'application/json', Accept: 'application/json' } },
    ]);
    const scoped = baseUrl.includes('api.atlassian.com');
    const expectedKeys = override ? ['atlassian.baseUrl'] : ['atlassian.baseUrl', 'atlassian.jira.legacyApiMode'];
    if (scoped) expectedKeys.push('atlassian.jira.cloudId');
    expect(mockConfigService.get).toHaveBeenCalledTimes(expectedKeys.length);
    expect(mockConfigService.get.mock.calls).toEqual(expectedKeys.map(key => [key]));
  });

  it.each([true, false])('routes priority, create metadata, and creation in legacy mode %s', async legacy => {
    mockConfigService.get.mockImplementation((key: string) => {
      if (key === 'atlassian.jira.legacyApiMode') return legacy;
      if (key === 'atlassian.jira.cloudId') return 'cloud-1';
      return defaultMockGet?.(key);
    });
    mockConfigService.get.mockClear();
    mockHttpService.get.mockReturnValueOnce(of({ data: [{ id: '1', name: 'High' }] }))
      .mockReturnValueOnce(of({ data: { issueTypes: [{ id: '42', name: 'Task' }] } }))
      .mockReturnValueOnce(of({ data: { fields: { priority: { allowedValues: [{ name: 'High' }] } } } }));
    mockHttpService.post.mockReturnValueOnce(of({ data: { key: 'TEST-1' } }));
    const base = legacy ? 'https://test.atlassian.net' : 'https://api.atlassian.com/ex/jira/cloud-1';
    const headers = { Authorization: 'Basic dGVzdEBleGFtcGxlLmNvbTp0ZXN0LXRva2Vu',
      'Content-Type': 'application/json', Accept: 'application/json' };
    await expect(service.resolveValidPriorityName('High')).resolves.toBe('High');
    expect(mockHttpService.get).toHaveBeenCalledTimes(1);
    expect(mockHttpService.get.mock.calls[0]).toEqual([`${base}/rest/api/3/priority`, { headers }]);
    await expect(service.createTicket({ project: 'TEST', summary: 'Title', description: 'Body',
      issueType: 'Task', priority: 'High' })).resolves.toBe('TEST-1');
    expect(mockHttpService.get).toHaveBeenCalledTimes(3);
    expect(mockHttpService.get.mock.calls[1]).toEqual([`${base}/rest/api/3/issue/createmeta/TEST/issuetypes`, { headers }]);
    expect(mockHttpService.get.mock.calls[2]).toEqual([`${base}/rest/api/3/issue/createmeta/TEST/issuetypes/42`, { headers }]);
    expect(mockHttpService.post).toHaveBeenCalledTimes(1);
    expect(mockHttpService.post.mock.calls[0]).toEqual([`${base}/rest/api/3/issue`, expect.objectContaining({
      fields: expect.objectContaining({ summary: 'Title', priority: { name: 'High' } }),
    }), { headers }]);
    expect(mockHttpService.put).not.toHaveBeenCalled();
    expect(mockConfigService.get).toHaveBeenCalledTimes(legacy ? 12 : 16);
    expect(mockConfigService.get.mock.calls).toContainEqual(['atlassian.baseUrl']);
  });

  it.each([true, false])('routes reads, updates, and searches in legacy mode %s', async legacy => {
    mockConfigService.get.mockImplementation((key: string) => {
      if (key === 'atlassian.jira.legacyApiMode') return legacy;
      if (key === 'atlassian.jira.cloudId') return 'cloud-1';
      return defaultMockGet?.(key);
    });
    mockConfigService.get.mockClear();
    const fields = { summary: 'Title', status: { name: 'Open' }, issuetype: { name: 'Task' },
      created: '2024-01-01', updated: '2024-01-01' };
    mockHttpService.get.mockReturnValueOnce(of({ data: { key: 'TEST-1', id: '1', fields } }));
    mockHttpService.put.mockReturnValueOnce(of({ data: {} }));
    mockHttpService.post.mockReturnValueOnce(of({ data: { issues: [] } }));
    const base = legacy ? 'https://test.atlassian.net' : 'https://api.atlassian.com/ex/jira/cloud-1';
    const headers = { Authorization: 'Basic dGVzdEBleGFtcGxlLmNvbTp0ZXN0LXRva2Vu',
      'Content-Type': 'application/json', Accept: 'application/json' };
    await expect(service.getTicket('TEST-1')).resolves.toMatchObject({ key: 'TEST-1', summary: 'Title' });
    expect(mockHttpService.get).toHaveBeenCalledTimes(1);
    expect(mockHttpService.get.mock.calls[0]).toEqual([`${base}/rest/api/3/issue/TEST-1`, { headers }]);
    await expect(service.updateTicket('TEST-1', { summary: 'Updated' })).resolves.toBeUndefined();
    expect(mockHttpService.put).toHaveBeenCalledTimes(1);
    expect(mockHttpService.put.mock.calls[0]).toEqual([
      `${base}/rest/api/3/issue/TEST-1`, { fields: { summary: 'Updated' } }, { headers },
    ]);
    await expect(service.searchTickets({ jql: 'project = TEST' })).resolves.toEqual([]);
    expect(mockHttpService.post).toHaveBeenCalledTimes(1);
    expect(mockHttpService.post.mock.calls[0]).toEqual([
      `${base}/rest/api/3/search/jql`, expect.objectContaining({ jql: 'project = TEST' }), { headers },
    ]);
    expect(mockConfigService.get).toHaveBeenCalledTimes(legacy ? 18 : 21);
    expect(mockConfigService.get.mock.calls).toContainEqual(['atlassian.baseUrl']);
  });

  it('uses the Jira gateway when scoped mode and cloud ID are configured', async () => {
    jest.spyOn(configService, 'get').mockImplementation((key: string) => {
      if (key === 'atlassian.jira.legacyApiMode') return false;
      if (key === 'atlassian.jira.cloudId') return 'cloud-1';
      if (key === 'atlassian.baseUrl') return 'https://test.atlassian.net';
      return undefined;
    });
    mockHttpService.get.mockReturnValue(of({ data: [] }));
    await expect(service.resolveValidPriorityName('High')).resolves.toBeUndefined();
    expect(mockHttpService.get).toHaveBeenCalledTimes(1);
    expect(mockHttpService.get.mock.calls[0][0]).toBe('https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/priority');
  });

  it('discovers the cloud ID without authentication and caches it for the site', async () => {
    mockConfigService.get.mockImplementation((key: string) => {
      if (key === 'atlassian.jira.legacyApiMode') return false;
      return defaultMockGet?.(key);
    });
    mockHttpService.get.mockReturnValueOnce(of({ data: { cloudId: 'cloud-2' } }))
      .mockReturnValue(of({ data: [] }));
    await service.resolveValidPriorityName('High');
    await service.resolveValidPriorityName('High');
    expect(mockHttpService.get).toHaveBeenCalledTimes(3);
    expect(mockHttpService.get.mock.calls[0]).toEqual(['https://test.atlassian.net/_edge/tenant_info']);
    expect(mockHttpService.get.mock.calls[1][0]).toBe('https://api.atlassian.com/ex/jira/cloud-2/rest/api/3/priority');
    expect(mockHttpService.get.mock.calls[2][0]).toBe('https://api.atlassian.com/ex/jira/cloud-2/rest/api/3/priority');
    expect(mockHttpService.get.mock.calls[1][1].headers.Authorization).toBe('Basic dGVzdEBleGFtcGxlLmNvbTp0ZXN0LXRva2Vu');
  });

  it.each([{}, { cloudId: '' }])('rejects invalid tenant lookup data %j without retrying', async data => {
    mockConfigService.get.mockImplementation((key: string) => {
      if (key === 'atlassian.jira.legacyApiMode') return false;
      return defaultMockGet?.(key);
    });
    mockHttpService.get.mockReturnValue(of({ data }));
    await expect(service.resolveCreatePriorityName('TEST', 'Task', 'High'))
      .rejects.toMatchObject({ name: 'JiraApiError', recoverable: false });
    expect(mockHttpService.get).toHaveBeenCalledTimes(1);
    expect(mockHttpService.get.mock.calls[0]).toEqual(['https://test.atlassian.net/_edge/tenant_info']);
  });

  it('logs and keeps the cloud ID message when the tenant lookup request fails', async () => {
    mockConfigService.get.mockImplementation((key: string) => {
      if (key === 'atlassian.jira.legacyApiMode') return false;
      return defaultMockGet?.(key);
    });
    mockHttpService.get.mockReturnValue(throwError(() => new Error('socket hang up')));
    await expect(service.getTicket('TEST-1')).rejects.toMatchObject({
      name: 'JiraApiError',
      recoverable: false,
      message: expect.stringContaining('Failed to discover Jira cloud ID'),
    });
    expect(mockHttpService.get).toHaveBeenCalledTimes(1);
    expect(mockLoggerService.error).toHaveBeenCalledWith('Failed to get ticket TEST-1', expect.any(String));
  });

  it('discovers a new cloud ID when the Jira site changes', async () => {
    let site = 'https://first.atlassian.net';
    mockConfigService.get.mockImplementation((key: string) => {
      if (key === 'atlassian.jira.legacyApiMode') return false;
      if (key === 'atlassian.baseUrl') return site;
      return defaultMockGet?.(key);
    });
    mockHttpService.get.mockReturnValueOnce(of({ data: { cloudId: 'first' } }))
      .mockReturnValueOnce(of({ data: [] }))
      .mockReturnValueOnce(of({ data: { cloudId: 'second' } }))
      .mockReturnValueOnce(of({ data: [] }));
    await service.resolveValidPriorityName('High');
    site = 'https://second.atlassian.net';
    await service.resolveValidPriorityName('High');
    expect(mockHttpService.get).toHaveBeenCalledTimes(4);
    expect(mockHttpService.get.mock.calls[0]).toEqual(['https://first.atlassian.net/_edge/tenant_info']);
    expect(mockHttpService.get.mock.calls[2]).toEqual(['https://second.atlassian.net/_edge/tenant_info']);
    expect(mockHttpService.get.mock.calls[3][0]).toBe('https://api.atlassian.com/ex/jira/second/rest/api/3/priority');
  });

  it.each([
    [true, 'Authentication failed. Check your Jira email and API token.'],
    [false, 'Authentication failed. Check your Jira email, scoped API token, and Jira scopes.'],
  ])('gives mode-specific guidance for a 401', async (legacy, message) => {
    mockConfigService.get.mockImplementation((key: string) => {
      if (key === 'atlassian.jira.legacyApiMode') return legacy;
      if (key === 'atlassian.jira.cloudId') return 'cloud-1';
      return defaultMockGet?.(key);
    });
    mockHttpService.get.mockReturnValue(throwError(() => ({ response: { status: 401, data: {} } })));
    await expect(service.getTicket('TEST-1')).rejects.toMatchObject({ message, recoverable: false });
    expect(mockHttpService.get).toHaveBeenCalledTimes(1);
    expect(mockHttpService.get.mock.calls[0][0]).toBe(legacy
      ? 'https://test.atlassian.net/rest/api/3/issue/TEST-1'
      : 'https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/TEST-1');
  });

  describe('Markdown to ADF Conversion', () => {
    type AdfNode = {
      type?: string; content: any[]; attrs?: Record<string, unknown>;
      marks?: any[]; text?: string; [key: string]: unknown;
    };
    type AdfDoc = { content: AdfNode[] };
    it('should convert simple text to ADF', () => {
      const markdown = 'Hello world';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf).toEqual({
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Hello world' }],
          },
        ],
      });
    });

    it('should convert headers to ADF', () => {
      const markdown = '# Heading 1\n## Heading 2';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content).toHaveLength(2);
      expect(adf.content[0]).toEqual({
        type: 'heading',
        attrs: { level: 1 },
        content: [{ type: 'text', text: 'Heading 1' }],
      });
      expect(adf.content[1]).toEqual({
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: 'Heading 2' }],
      });
    });

    it('should convert bold text to ADF', () => {
      const markdown = 'This is **bold** text';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content[0].content).toEqual([
        { type: 'text', text: 'This is ' },
        { type: 'text', text: 'bold', marks: [{ type: 'strong' }] },
        { type: 'text', text: ' text' },
      ]);
    });

    it('should convert italic text to ADF', () => {
      const markdown = 'This is *italic* text';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content[0].content).toEqual([
        { type: 'text', text: 'This is ' },
        { type: 'text', text: 'italic', marks: [{ type: 'em' }] },
        { type: 'text', text: ' text' },
      ]);
    });

    it('should convert inline code delimiters to ADF code marks', () => {
      const markdown = 'Use `npm install` to install';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content[0].content).toEqual([
        { type: 'text', text: 'Use ' },
        { type: 'text', text: 'npm install', marks: [{ type: 'code' }] },
        { type: 'text', text: ' to install' },
      ]);
    });

    it('should preserve inline code marks inside bullet list items', () => {
      const markdown = '- `service-document-task-role` has access to `/service-a/dev/config`';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content[0]).toEqual({
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'text',
                    text: 'service-document-task-role',
                    marks: [{ type: 'code' }],
                  },
                  { type: 'text', text: ' has access to ' },
                  {
                    type: 'text',
                    text: '/service-a/dev/config',
                    marks: [{ type: 'code' }],
                  },
                ],
              },
            ],
          },
        ],
      });
    });

    it('should convert code blocks to ADF', () => {
      const markdown = '```javascript\nconst x = 1;\n```';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content[0]).toEqual({
        type: 'codeBlock',
        attrs: { language: 'javascript' },
        content: [{ type: 'text', text: 'const x = 1;' }],
      });
    });

    it('should convert bullet lists to ADF', () => {
      const markdown = '- Item 1\n- Item 2\n- Item 3';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content[0].type).toBe('bulletList');
      expect(adf.content[0].content).toHaveLength(3);
    });

    it('should normalize indented star bullets to a Jira bullet list', () => {
      const markdown = '  * Item 1\n    * Item 2';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content[0].type).toBe('bulletList');
      expect(adf.content[0].content).toHaveLength(2);
      expect(adf.content[0].content[0].content[0].content).toEqual([{ type: 'text', text: 'Item 1' }]);
    });

    it('should convert nested bullet lists to nested ADF bullet lists', () => {
      const markdown = ['- Parent item', '  - Child item 1', '  - Child item 2', '- Sibling item'].join('\n');
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content[0]).toEqual({
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: 'Parent item' }],
              },
              {
                type: 'bulletList',
                content: [
                  {
                    type: 'listItem',
                    content: [
                      {
                        type: 'paragraph',
                        content: [{ type: 'text', text: 'Child item 1' }],
                      },
                    ],
                  },
                  {
                    type: 'listItem',
                    content: [
                      {
                        type: 'paragraph',
                        content: [{ type: 'text', text: 'Child item 2' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
          {
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: 'Sibling item' }],
              },
            ],
          },
        ],
      });
    });

    it('should convert ordered lists to ADF', () => {
      const markdown = '1. First\n2. Second\n3. Third';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content[0].type).toBe('orderedList');
      expect(adf.content[0].content).toHaveLength(3);
    });

    it('should produce a single orderedList when items are separated by blank lines', () => {
      const markdown = '1. First\n\n2. Second\n\n3. Third';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content).toHaveLength(1);
      expect(adf.content[0].type).toBe('orderedList');
      expect(adf.content[0].content).toHaveLength(3);
    });

    it('should produce a single bulletList when items are separated by blank lines', () => {
      const markdown = '- Alpha\n\n- Beta\n\n- Gamma';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content).toHaveLength(1);
      expect(adf.content[0].type).toBe('bulletList');
      expect(adf.content[0].content).toHaveLength(3);
    });

    it('should degrade markdown tables to bullet lists', () => {
      const markdown = '| ID | Name |\n|---|---|\n| 1 | Alice |\n| 2 | Bob |';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content).toHaveLength(1);
      expect(adf.content[0].type).toBe('bulletList');
      expect(adf.content[0].content).toHaveLength(2);

      const firstItemText = adf.content[0].content[0].content[0].content[0].text;
      expect(firstItemText).toContain('ID: 1');
      expect(firstItemText).toContain('Name: Alice');
    });

    it('should degrade a header-only table to bullet list of cells', () => {
      const markdown = '| Foo | Bar | Baz |';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content).toHaveLength(1);
      expect(adf.content[0].type).toBe('bulletList');
      expect(adf.content[0].content).toHaveLength(3);
    });

    it('should normalize Jira wiki code fences to ADF code blocks', () => {
      const markdown = '{code:json}\n{\n  "id": "123"\n}\n{code}';
      const adf = service.markdownToADF(markdown) as AdfDoc;

      expect(adf.content[0]).toEqual({
        type: 'codeBlock',
        attrs: { language: 'json' },
        content: [{ type: 'text', text: '{\n  "id": "123"\n}' }],
      });
    });
  });

  describe('ADF to Markdown Conversion', () => {
    it('should convert simple ADF paragraph to markdown', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Hello world' }],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown.trim()).toBe('Hello world');
    });

    it('should convert ADF heading to markdown', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'heading',
            attrs: { level: 2 },
            content: [{ type: 'text', text: 'Heading' }],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown.trim()).toBe('## Heading');
    });

    it('should convert ADF with bold text to markdown', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'This is ' },
              { type: 'text', text: 'bold', marks: [{ type: 'strong' }] },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown.trim()).toBe('This is **bold**');
    });

    it('should convert ADF bullet list to markdown', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'Item 1' }],
                  },
                ],
              },
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'Item 2' }],
                  },
                ],
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown.trim()).toBe('- Item 1\n- Item 2');
    });

    it('should convert hardBreak nodes within a paragraph', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Line one' }, { type: 'hardBreak' }, { type: 'text', text: 'Line two' }],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown.trim()).toBe('Line one\nLine two');
    });

    it('should convert nested bullet list inside a list item', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'Parent' }],
                  },
                  {
                    type: 'bulletList',
                    content: [
                      {
                        type: 'listItem',
                        content: [
                          {
                            type: 'paragraph',
                            content: [{ type: 'text', text: 'Child' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('Parent');
      expect(markdown).toContain('Child');
    });

    it('should convert blockquote to markdown', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'blockquote',
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: 'Quoted text' }],
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('> Quoted text');
    });

    it('should convert rule to horizontal rule', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Before' }] },
          { type: 'rule' },
          { type: 'paragraph', content: [{ type: 'text', text: 'After' }] },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('---');
    });

    it('should convert inlineCard to its URL', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'See ' },
              {
                type: 'inlineCard',
                attrs: { url: 'https://example.com' },
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('https://example.com');
    });

    it('should convert mixed content (heading + paragraph + bulletList + blockquote)', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'heading',
            attrs: { level: 2 },
            content: [{ type: 'text', text: 'Title' }],
          },
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Some text' }],
          },
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'Bullet' }],
                  },
                ],
              },
            ],
          },
          {
            type: 'blockquote',
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: 'A quote' }],
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('## Title');
      expect(markdown).toContain('Some text');
      expect(markdown).toContain('- Bullet');
      expect(markdown).toContain('> A quote');
    });

    it('should handle multi-paragraph list item with separator', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'First paragraph' }],
                  },
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'Second paragraph' }],
                  },
                ],
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('First paragraph');
      expect(markdown).toContain('Second paragraph');
      expect(markdown).not.toContain('First paragraphSecond paragraph');
    });

    it('should normalize wiki markup {code:lang} blocks in text to markdown code fences', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: '{code:css}@media print {\n.a4-page {\ndisplay: block;\n}\n}{code}',
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('```css');
      expect(markdown).toContain('```');
      expect(markdown).not.toContain('{code:css}');
      expect(markdown).not.toContain('{code}');
    });

    it('should normalize wiki markup {{monospace}} to inline code in text', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: 'The {{bufferPx}} variable controls spacing.',
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('`bufferPx`');
      expect(markdown).not.toContain('{{bufferPx}}');
    });

    it('should normalize wiki markup # ordered list items to markdown numbered lists', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: [
                  '# *Ghost page* - blank trailing page',
                  '# *Footer gap* - red footer bar',
                  '# *Content splitting* - day blocks split',
                ].join('\n'),
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('1. ');
      expect(markdown).toContain('2. ');
      expect(markdown).toContain('3. ');
      expect(markdown).not.toMatch(/^# \*/m);
    });

    it('should normalize wiki markup {noformat} blocks to code fences', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: '{noformat}some raw output{noformat}',
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('```\nsome raw output\n```');
      expect(markdown).not.toContain('{noformat}');
    });

    it('should convert expand node preserving title and content', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'expand',
            attrs: { title: 'Technical Details' },
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: 'Detailed info here.' }],
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('Technical Details');
      expect(markdown).toContain('Detailed info here.');
    });

    it('should convert panel node preserving content', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'panel',
            attrs: { panelType: 'info' },
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: 'Info panel content.' }],
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('Info panel content.');
    });

    it('should convert status inline node', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Status: ' },
              {
                type: 'status',
                attrs: { text: 'IN PROGRESS', color: 'blue' },
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('IN PROGRESS');
    });

    it('should convert mention inline node', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Assigned to ' },
              { type: 'mention', attrs: { text: '@alice' } },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('@alice');
    });

    it('should convert emoji inline node', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Status: ' },
              { type: 'emoji', attrs: { shortName: ':thumbsup:' } },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain(':thumbsup:');
    });

    it('should handle strikethrough mark', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: 'removed',
                marks: [{ type: 'strike' }],
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('~~removed~~');
    });

    it('should normalize wiki markup * bullet items to markdown bullet lists', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: [
                  '* Introduce a normalization utility.',
                  '* The normalizer must operate on the lowest-common-denominator principle.',
                ].join('\n'),
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).toContain('- Introduce a normalization utility.');
      expect(markdown).toContain('- The normalizer must operate on the lowest-common-denominator principle.');
      expect(markdown).not.toMatch(/^\* /m);
    });

    it('should normalize {noformat} spanning multiple ADF paragraphs', () => {
      const adf = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: '{noformat}italic text → rendered as italic',
              },
            ],
          },
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: '→ plain text fallback{noformat}',
              },
            ],
          },
        ],
      };

      const markdown = service.adfToMarkdown(adf);
      expect(markdown).not.toContain('{noformat}');
      expect(markdown).toContain('```');
      expect(markdown).toContain('italic text');
      expect(markdown).toContain('plain text fallback');
    });

    it('should handle {noformat} on write path via normalizeMarkdownForADF (own-line)', () => {
      const markdown = '{noformat}\nsome raw output\n{noformat}';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).not.toContain('{noformat}');
      expect(nodes).toContain('codeBlock');
    });

    it('should handle inline {noformat} on write path via normalizeMarkdownForADF', () => {
      const markdown = '{noformat}italic text → rendered as italic{noformat}';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).not.toContain('{noformat}');
      expect(nodes).toContain('codeBlock');
    });

    it('should handle single-line {code:css} block at start of line on write path', () => {
      const markdown = '{code:css}.a4-page { display: block; }{code}';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).not.toContain('{code');
      expect(nodes).toContain('codeBlock');
    });

    it('should handle {{monospace}} on write path via normalizeMarkdownForADF', () => {
      const markdown = 'The {{bufferPx}} variable controls spacing.';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).not.toContain('{{');
      expect(nodes).not.toContain('}}');
      expect(nodes).toContain('code');
    });

    it('should handle multi-line {code:css} block at start of line on write path', () => {
      const markdown = '{code:css}\n.a4-page {\n  display: block;\n}\n{code}';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).toContain('codeBlock');
      expect(nodes).toContain('"language":"css"');
      expect(nodes).toContain('.a4-page');
      expect(nodes).not.toContain('{code');
    });

    it('should handle {code} without language specifier on write path', () => {
      const markdown = '{code}\nraw content here\n{code}';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).toContain('codeBlock');
      expect(nodes).toContain('raw content here');
      expect(nodes).not.toContain('{code}');
    });

    it('should handle indented {code:lang} block on write path', () => {
      const markdown = '  {code:css}\n  .a4-page { display: block; }\n  {code}';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).toContain('codeBlock');
      expect(nodes).toContain('"language":"css"');
      expect(nodes).toContain('.a4-page');
      expect(nodes).not.toContain('{code');
    });

    it('should handle indented {noformat} block on write path', () => {
      const markdown = '  {noformat}\n  raw output\n  {noformat}';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).toContain('codeBlock');
      expect(nodes).not.toContain('{noformat}');
    });

    it('should not match mid-line {code:lang}...{code} references in prose', () => {
      const markdown = 'Specifically, {code:lang}...{code} blocks should not be converted inline.';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).toContain('{code:lang}');
      expect(nodes).not.toContain('codeBlock');
    });

    it('should not match mid-line {noformat}...{noformat} references in prose', () => {
      const markdown = 'The {noformat}...{noformat} pattern should not be converted inline.';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).toContain('{noformat}');
      expect(nodes).not.toContain('codeBlock');
    });

    it('should convert consecutive # items to a numbered list on write path', () => {
      const markdown = '# Open the editor\n# Export to PDF\n# Observe the output';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).toContain('orderedList');
      expect(nodes).toContain('Open the editor');
      expect(nodes).toContain('Export to PDF');
      expect(nodes).toContain('Observe the output');
    });

    it('should not convert a single # heading to a numbered list on write path', () => {
      const markdown = '# Summary';
      const adf = service.markdownToADF(markdown);
      const nodes = JSON.stringify(adf);
      expect(nodes).toContain('heading');
      expect(nodes).not.toContain('orderedList');
    });
  });

  describe('wiki markup fixtures (shared corpus)', () => {
    describe('write path (markdownToADF)', () => {
      for (const fixture of WIKI_MARKUP_FIXTURES) {
        it(`should normalise ${fixture.label}`, () => {
          const adf = service.markdownToADF(fixture.writeInput);
          const nodes = JSON.stringify(adf);
          for (const expected of fixture.writeExpectContains) {
            expect(nodes).toContain(expected);
          }
          for (const unexpected of fixture.writeExpectNotContains) {
            expect(nodes).not.toContain(unexpected);
          }
        });
      }

      for (const fixture of PROSE_REFERENCE_FIXTURES) {
        it(`should preserve ${fixture.label}`, () => {
          const adf = service.markdownToADF(fixture.writeInput);
          const nodes = JSON.stringify(adf);
          expect(nodes).toContain(fixture.expectPreserved);
          expect(nodes).not.toContain('codeBlock');
        });
      }
    });

    describe('read path (adfToMarkdown)', () => {
      for (const fixture of WIKI_MARKUP_FIXTURES) {
        it(`should normalise ${fixture.label}`, () => {
          const adf = {
            type: 'doc',
            version: 1,
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: fixture.readInput }],
              },
            ],
          };
          const markdown = service.adfToMarkdown(adf);
          for (const expected of fixture.readExpectContains) {
            expect(markdown).toContain(expected);
          }
          for (const unexpected of fixture.readExpectNotContains) {
            expect(markdown).not.toContain(unexpected);
          }
        });
      }
    });
  });

  describe('round-trip invariants (markdownToADF → adfToMarkdown)', () => {
    it('should preserve code block content and language through a round trip', () => {
      const input = '{code:css}\n.a4-page { display: block; }\n{code}';
      const adf = service.markdownToADF(input);
      const output = service.adfToMarkdown(adf);
      expect(output).toContain('```css');
      expect(output).toContain('.a4-page');
      expect(output).toContain('```');
      expect(output).not.toContain('{code');
    });

    it('should preserve {noformat} content through a round trip', () => {
      const input = '{noformat}\nraw output here\n{noformat}';
      const adf = service.markdownToADF(input);
      const output = service.adfToMarkdown(adf);
      expect(output).toContain('```');
      expect(output).toContain('raw output here');
      expect(output).not.toContain('{noformat}');
    });

    it('should preserve inline code through a round trip', () => {
      const input = 'The {{bufferPx}} variable controls spacing.';
      const adf = service.markdownToADF(input);
      const output = service.adfToMarkdown(adf);
      expect(output).toContain('bufferPx');
      expect(output).not.toContain('{{');
    });

    it('should preserve ordered list items through a round trip', () => {
      const input = '# Open the editor\n# Export to PDF\n# Observe the output';
      const adf = service.markdownToADF(input);
      const output = service.adfToMarkdown(adf);
      expect(output).toContain('Open the editor');
      expect(output).toContain('Export to PDF');
      expect(output).toContain('Observe the output');
    });

    it('should preserve bullet list items through a round trip', () => {
      const input = '* Introduce a utility.\n* The normalizer must operate.';
      const adf = service.markdownToADF(input);
      const output = service.adfToMarkdown(adf);
      expect(output).toContain('Introduce a utility.');
      expect(output).toContain('The normalizer must operate.');
    });

    it('should not garble a description mixing real code blocks with prose text', () => {
      const input = [
        '### Summary',
        'When the user writes wiki markup in prose, it should not corrupt the output.',
        '',
        '{code:css}',
        '.a4-page { display: block; }',
        '{code}',
        '',
        'The {{bufferPx}} variable controls spacing.',
      ].join('\n');
      const adf = service.markdownToADF(input);
      const output = service.adfToMarkdown(adf);

      expect(output).toContain('```css');
      expect(output).toContain('.a4-page');
      expect(output).toContain('wiki markup');
      expect(output).toContain('bufferPx');
    });
  });

  describe('createTicket', () => {
    it('should build a create payload with adf code blocks and bullet lists', () => {
      const payload = service.buildCreatePayload({
        project: 'TEST',
        summary: 'Test issue',
        description: [
          '### Summary',
          'Generated summary',
          '',
          '```json',
          '{',
          '  "id": "123"',
          '}',
          '```',
          '',
          '### Acceptance Criteria',
          '- First item',
        ].join('\n'),
        issueType: 'Bug',
        priority: 'High',
      });

      expect(payload).toEqual({
        fields: expect.objectContaining({
          project: { key: 'TEST' },
          summary: 'Test issue',
          issuetype: { name: 'Bug' },
          priority: { name: 'High' },
          description: expect.objectContaining({
            type: 'doc',
            version: 1,
            content: expect.arrayContaining([
              expect.objectContaining({ type: 'codeBlock' }),
              expect.objectContaining({ type: 'bulletList' }),
            ]),
          }),
        }),
      });
    });

    it('should create a ticket successfully', async () => {
      const mockResponse = {
        data: { key: 'TEST-123', id: '10001' },
      };

      mockHttpService.post.mockReturnValue(of(mockResponse));

      const request = {
        project: 'TEST',
        summary: 'Test issue',
        description: 'Test description',
        issueType: 'Bug',
      };

      const result = await service.createTicket(request);

      expect(result).toBe('TEST-123');
      expect(mockHttpService.post).toHaveBeenCalledWith(
        'https://test.atlassian.net/rest/api/3/issue',
        expect.objectContaining({
          fields: expect.objectContaining({
            project: { key: 'TEST' },
            summary: 'Test issue',
            issuetype: { name: 'Bug' },
          }),
        }),
        expect.any(Object)
      );
    });

    it('should post generated service-a markdown as Jira ADF', async () => {
      jest.spyOn(service, 'resolveValidPriorityName').mockResolvedValue('Medium');
      mockHttpService.post.mockReturnValue(of({ data: { key: 'PROJ-123' } }));

      await service.createTicket({
        project: 'PROJ',
        summary: 'Create service document storage',
        description: [
          '### Summary',
          'Create a persisted service document flow.',
          '',
          '```typescript',
          'export class CreateServiceDocumentDto {',
          '  serviceId: string;',
          '}',
          '```',
          '',
          '### Technical Details',
          '- **Storage selection:** Persist documents in the existing service document namespace.',
          '- **Validation:** Reject missing service identifiers before writing.',
          '',
          '### Acceptance Criteria',
          '- Documents can be created from the API.',
          '- Invalid payloads return validation errors.',
          '',
          '### Unit Test Scope',
          '- DTO validation covers required fields.',
          '- Repository failures are surfaced clearly.',
        ].join('\n'),
        issueType: 'Story',
        priority: 'medium',
      });

      const payload = mockHttpService.post.mock.calls[0][1];
      const description = payload.fields.description;
      const adfNodes = collectAdfNodes(description);
      const serializedPayload = JSON.stringify(payload);
      const leakedBulletText = adfNodes.some(
        node =>
          node.type === 'text' && typeof node.text === 'string' && node.text.startsWith('- **Storage selection:**')
      );
      const storageSelectionText = adfNodes.find(node => node.type === 'text' && node.text === 'Storage selection:');

      expect(description.type).toBe('doc');
      expect(adfNodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'heading' }),
          expect.objectContaining({ type: 'codeBlock' }),
          expect.objectContaining({ type: 'bulletList' }),
        ])
      );
      expect(serializedPayload).not.toContain('{noformat}');
      expect(serializedPayload).not.toContain('{code}');
      expect(leakedBulletText).toBe(false);
      expect(storageSelectionText).toEqual(
        expect.objectContaining({
          marks: [{ type: 'strong' }],
        })
      );
    });

    it('should post health-check ticket markdown without Jira wiki marker leaks', async () => {
      jest.spyOn(service, 'resolveCreatePriorityName').mockResolvedValue('Low');
      mockHttpService.post.mockReturnValue(of({ data: { key: 'PROJ-3090' } }));

      await service.createTicket({
        project: 'PROJ',
        summary: 'Fix `service-a` startup failures: health-check grace period too short',
        description: [
          '### Summary',
          '',
          'The `service-a` ECS task fails to remain healthy during startup because '
          + 'ECS marks the task unhealthy before the Node.js process has fully initialised, causing repeated restarts.',
          '',
          'The `customer-service-c` task previously required a longer health-check '
          + 'grace period for the same reason; `service-a` needs the same treatment.',
          '',
          '#### Technical Details',
          '',
          '- Increase the ECS service `health_check_grace_period_seconds` for `service-a`. '
          + 'Use the `customer-service-c` Terraform module as the reference pattern.',
          '',
          '### Acceptance Criteria',
          '',
          '- ECS health checks pass on first deployment without triggering a restart loop.',
        ].join('\n'),
        issueType: 'Bug',
        priority: 'low',
      });

      const payload = mockHttpService.post.mock.calls[0][1];
      const adfNodes = collectAdfNodes(payload.fields.description);
      const rawBulletParagraph = adfNodes.some(
        node => node.type === 'text' && typeof node.text === 'string' && /^[*-]\s/.test(node.text)
      );
      const wikiInlineCodeText = adfNodes.some(
        node =>
          node.type === 'text'
          && typeof node.text === 'string'
          && (node.text.includes('{{') || node.text.includes('}}'))
      );
      const inlineCodeMark = adfNodes.some(
        node => node.type === 'text' && Array.isArray(node.marks) && node.marks.some(mark => mark.type === 'code')
      );

      expect(payload.fields.summary).toBe('Fix service-a startup failures: health-check grace period too short');
      expect(adfNodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'heading' }),
          expect.objectContaining({ type: 'bulletList' }),
        ])
      );
      expect(wikiInlineCodeText).toBe(false);
      expect(rawBulletParagraph).toBe(false);
      expect(inlineCodeMark).toBe(true);
    });

    it('should throw error when Jira is not configured', async () => {
      const unconfiguredService = new JiraService(
        {
          get: jest.fn().mockReturnValue(undefined),
        } as any,
        httpService,
        mockLoggerService as any,
        mockIssueTrackerConfigService as any
      );

      await expect(
        unconfiguredService.createTicket({
          project: 'TEST',
          summary: 'Test',
          description: 'Test',
          issueType: 'Bug',
        })
      ).rejects.toThrow(JiraApiError);
    });

    it('should handle 401 authentication error', async () => {
      mockHttpService.post.mockReturnValue(
        throwError(() => ({
          response: {
            status: 401,
            data: { errorMessages: ['Invalid credentials'] },
          },
        }))
      );

      await expect(
        service.createTicket({
          project: 'TEST',
          summary: 'Test',
          description: 'Test',
          issueType: 'Bug',
        })
      ).rejects.toThrow('Authentication failed');
    });
  });

  describe('updateTicket', () => {
    it('should build an update payload with adf description content only', () => {
      const payload = service.buildUpdatePayload({
        description: [
          '### Summary',
          'Preview update path',
          '',
          '```ts',
          'const x = 1;',
          '```',
          '',
          '- First bullet',
          '',
          '1. First ordered item',
        ].join('\n'),
      });

      const description = payload.fields.description;
      const adfNodes = collectAdfNodes(description);

      expect(payload).toEqual({
        fields: {
          description: expect.objectContaining({
            type: 'doc',
            version: 1,
          }),
        },
      });
      expect(adfNodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'heading' }),
          expect.objectContaining({ type: 'codeBlock' }),
          expect.objectContaining({ type: 'bulletList' }),
          expect.objectContaining({ type: 'orderedList' }),
        ])
      );
    });

    it('should send only the Jira description field during updates', async () => {
      mockHttpService.put.mockReturnValue(of({ data: {} }));

      await service.updateTicket('TEST-123', {
        description: '### Summary\nUpdate the Jira description only',
      });

      expect(mockHttpService.put).toHaveBeenCalledWith(
        'https://test.atlassian.net/rest/api/3/issue/TEST-123',
        {
          fields: {
            description: expect.objectContaining({
              type: 'doc',
            }),
          },
        },
        expect.any(Object)
      );
    });
  });

  describe('getTicket', () => {
    it('should fetch a ticket successfully', async () => {
      const mockResponse = {
        data: {
          key: 'TEST-123',
          id: '10001',
          fields: {
            summary: 'Test issue',
            description: {
              type: 'doc',
              version: 1,
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'Test description' }],
                },
              ],
            },
            status: { name: 'Open' },
            issuetype: { name: 'Bug' },
            priority: { name: 'High' },
            assignee: { displayName: 'John Doe' },
            reporter: { displayName: 'Jane Doe' },
            created: '2024-01-01T10:00:00.000Z',
            updated: '2024-01-02T10:00:00.000Z',
            labels: ['bug', 'urgent'],
            components: [{ name: 'Backend' }],
          },
        },
      };

      mockHttpService.get.mockReturnValue(of(mockResponse));

      const result = await service.getTicket('TEST-123');

      expect(result.key).toBe('TEST-123');
      expect(result.summary).toBe('Test issue');
      expect(result.description.trim()).toBe('Test description');
      expect(result.status).toBe('Open');
      expect(result.issueType).toBe('Bug');
    });
  });

  describe('createTicket priority handling', () => {
    it('should resolve medium to Minor when create metadata allows Minor but not Medium', async () => {
      mockHttpService.get
        .mockReturnValueOnce(
          of({
            data: {
              issueTypes: [{ id: '10001', name: 'Task' }],
            },
          })
        )
        .mockReturnValueOnce(
          of({
            data: {
              fields: {
                priority: {
                  allowedValues: [
                    { id: '1', name: 'Major' },
                    { id: '2', name: 'Minor' },
                    { id: '3', name: 'Trivial' },
                  ],
                },
              },
            },
          })
        );
      mockHttpService.post.mockReturnValue(of({ data: { key: 'PROJ-102' } }));

      const key = await service.createTicket({
        project: 'PROJ',
        summary: 'Test ticket',
        description: 'desc',
        issueType: 'Task',
        priority: 'medium',
      });

      expect(key).toBe('PROJ-102');
      const payload = mockHttpService.post.mock.calls[0][1];
      expect(payload.fields.priority).toEqual({ name: 'Minor' });
    });

    it('should prefer an exact allowed priority value over aliases', async () => {
      mockHttpService.get
        .mockReturnValueOnce(
          of({
            data: {
              issueTypes: [{ id: '10001', name: 'Task' }],
            },
          })
        )
        .mockReturnValueOnce(
          of({
            data: {
              fields: {
                priority: {
                  allowedValues: [
                    { id: '1', name: 'Medium' },
                    { id: '2', name: 'Minor' },
                  ],
                },
              },
            },
          })
        );
      mockHttpService.post.mockReturnValue(of({ data: { key: 'PROJ-103' } }));

      const key = await service.createTicket({
        project: 'PROJ',
        summary: 'Test ticket',
        description: 'desc',
        issueType: 'Task',
        priority: 'medium',
      });

      expect(key).toBe('PROJ-103');
      const payload = mockHttpService.post.mock.calls[0][1];
      expect(payload.fields.priority).toEqual({ name: 'Medium' });
    });

    it('should omit priority when create metadata does not expose the priority field', async () => {
      mockHttpService.get
        .mockReturnValueOnce(
          of({
            data: {
              issueTypes: [{ id: '10001', name: 'Task' }],
            },
          })
        )
        .mockReturnValueOnce(
          of({
            data: {
              fields: {},
            },
          })
        );
      mockHttpService.post.mockReturnValue(of({ data: { key: 'PROJ-104' } }));

      const key = await service.createTicket({
        project: 'PROJ',
        summary: 'Test ticket',
        description: 'desc',
        issueType: 'Task',
        priority: 'medium',
      });

      expect(key).toBe('PROJ-104');
      const payload = mockHttpService.post.mock.calls[0][1];
      expect(payload.fields.priority).toBeUndefined();
    });

    it('should omit priority when no matching priority name is found', async () => {
      // Priority lookup returns no match
      mockHttpService.get.mockReturnValue(
        of({
          data: [
            { id: '1', name: 'P1' },
            { id: '2', name: 'P2' },
          ],
        })
      );
      // Create ticket succeeds
      mockHttpService.post.mockReturnValue(of({ data: { key: 'PROJ-100' } }));

      const key = await service.createTicket({
        project: 'PROJ',
        summary: 'Test ticket',
        description: 'desc',
        issueType: 'Task',
        priority: 'High',
      });

      expect(key).toBe('PROJ-100');
      const payload = mockHttpService.post.mock.calls[0][1];
      expect(payload.fields.priority).toBeUndefined();
    });

    it('should include priority when the resolved name matches', async () => {
      // Priority lookup returns a match
      mockHttpService.get.mockReturnValue(
        of({
          data: [
            { id: '2', name: 'High' },
            { id: '3', name: 'Medium' },
          ],
        })
      );
      mockHttpService.post.mockReturnValue(of({ data: { key: 'PROJ-101' } }));

      const key = await service.createTicket({
        project: 'PROJ',
        summary: 'Test ticket',
        description: 'desc',
        issueType: 'Task',
        priority: 'High',
      });

      expect(key).toBe('PROJ-101');
      const payload = mockHttpService.post.mock.calls[0][1];
      expect(payload.fields.priority).toEqual({ name: 'High' });
    });

    it('should retry without priority when Jira rejects a resolved priority field', async () => {
      mockHttpService.get
        .mockReturnValueOnce(
          of({
            data: {
              issueTypes: [{ id: '10001', name: 'Task' }],
            },
          })
        )
        .mockReturnValueOnce(
          of({
            data: {
              fields: {
                priority: {
                  allowedValues: [{ id: '3', name: 'Medium' }],
                },
              },
            },
          })
        );

      mockHttpService.post
        .mockImplementationOnce(() =>
          throwError(() => ({
            response: {
              status: 400,
              data: { errors: { priority: 'Priority is not valid' } },
            },
          }))
        )
        .mockImplementationOnce((_url: string, payload: any) => {
          expect(payload.fields.priority).toBeUndefined();
          return of({ data: { key: 'PROJ-200' } });
        });

      const key = await service.createTicket({
        project: 'PROJ',
        summary: 'Test ticket',
        description: 'desc',
        issueType: 'Task',
        priority: 'Medium',
      });

      expect(key).toBe('PROJ-200');
      expect(mockHttpService.post).toHaveBeenCalledTimes(2);
    });
  });

  describe('resolveValidPriorityName', () => {
    it('should return the exact Jira priority name when a case-insensitive match is found', async () => {
      mockHttpService.get.mockReturnValue(
        of({
          data: [
            { id: '1', name: 'Highest' },
            { id: '2', name: 'High' },
            { id: '3', name: 'Medium' },
            { id: '4', name: 'Low' },
            { id: '5', name: 'Lowest' },
          ],
        })
      );

      const result = await service.resolveValidPriorityName('high');
      expect(result).toBe('High');
    });

    it('should return undefined when no matching priority exists', async () => {
      mockHttpService.get.mockReturnValue(
        of({
          data: [
            { id: '1', name: 'P1' },
            { id: '2', name: 'P2' },
            { id: '3', name: 'P3' },
          ],
        })
      );

      const result = await service.resolveValidPriorityName('High');
      expect(result).toBeUndefined();
    });

    it('should return undefined when the priority fetch fails', async () => {
      mockHttpService.get.mockReturnValue(throwError(() => new Error('Network error')));

      const result = await service.resolveValidPriorityName('High');
      expect(result).toBeUndefined();
      expect(mockLoggerService.warn).toHaveBeenLastCalledWith(
        'Failed to fetch Jira priorities while resolving requested priority "High". Creating ticket without priority.'
      );
    });
  });

  describe('resolveCreatePriorityName', () => {
    it('should warn and fall back to the global priority list when create metadata lookup fails', async () => {
      jest.spyOn(service as any, 'resolveCreatePriorityFromMetadata')
        .mockRejectedValue(new Error('metadata unavailable'));
      const fallbackSpy = jest.spyOn(service, 'resolveValidPriorityName').mockResolvedValue('Medium');

      const result = await service.resolveCreatePriorityName('PROJ', 'Task', 'medium');

      expect(result).toBe('Medium');
      expect(fallbackSpy).toHaveBeenCalledWith('medium');
      expect(mockLoggerService.warn).toHaveBeenLastCalledWith(
        'Failed to resolve Jira create priority metadata for PROJ Task while '
        + 'resolving requested priority "medium". Falling back to the global priority list.'
      );
    });

    it('should warn and fall back to the global priority list when issue type metadata is missing', async () => {
      const issueTypeSpy = jest.spyOn(service as any, 'resolveCreateIssueTypeId')
        .mockResolvedValue(undefined);
      const fallbackSpy = jest.spyOn(service, 'resolveValidPriorityName').mockResolvedValue('Medium');

      const result = await service.resolveCreatePriorityName('PROJ', 'Task', 'medium');

      expect(result).toBe('Medium');
      expect(issueTypeSpy).toHaveBeenCalledWith('PROJ', 'Task');
      expect(fallbackSpy).toHaveBeenCalledWith('medium');
      expect(mockLoggerService.warn).toHaveBeenLastCalledWith(
        'Failed to resolve Jira create metadata for PROJ Task while '
        + 'resolving requested priority "medium". Falling back to the global priority list.'
      );
    });

    it('should warn when create metadata omits priority and create the ticket without priority', async () => {
      jest.spyOn(service as any, 'resolveCreateIssueTypeId').mockResolvedValue('42');
      const allowedSpy = jest.spyOn(service as any, 'fetchCreateAllowedPriorities')
        .mockResolvedValue(undefined);

      const result = await service.resolveCreatePriorityName('PROJ', 'Task', 'medium');

      expect(result).toBeUndefined();
      expect(allowedSpy).toHaveBeenCalledWith('PROJ', '42');
      expect(mockLoggerService.warn).toHaveBeenLastCalledWith(
        'Jira create metadata for PROJ Task does not expose priority while '
        + 'resolving requested priority "medium". Creating ticket without priority.'
      );
    });
  });
});
