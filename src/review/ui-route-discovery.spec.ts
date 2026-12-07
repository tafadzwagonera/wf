import * as http from 'http';
import { AddressInfo } from 'net';
import { discoverRoutes, isRouteMissing } from './ui-route-discovery';

const pages: Record<string, string> = {
  '/en-us': '<a href="/en-us/classic">Classic</a><a href="/en-us/premium">Premium</a><a href="/en-us/_nuxt/app.js">x</a>'
    + '<a href="https://other.example/en-us/offsite">off</a><a href="#top">top</a><a href="/de/classic">other market</a>',
  '/en-us/classic': '<a href="/en-us/classic/tours/great-britain">GB</a><a href="/en-us/classic/tours/nile-jewel?x=1#y">NJ</a>'
    + '<a href="/en-us/logo.png">logo</a>',
  '/en-us/premium': '<a href="/en-us/premium/tours/rhine">Rhine</a><a href="/en-us/classic/tours/great-britain">GB again</a>',
};

const startServer = async (): Promise<{ server: http.Server; baseUrl: string }> => {
  const server = http.createServer((request, response) => {
    const body = pages[request.url?.split('?')[0] ?? ''];
    if (request.url === '/en-us/redirected') {
      response.writeHead(301, { location: '/en-us/classic/tours/missing' });
      response.end();
      return;
    }
    if (body === undefined) {
      response.writeHead(request.url === '/en-us/broken' ? 500 : 404, { 'content-type': 'text/html' });
      response.end('<a href="/en-us/classic/tours/should-not-be-read">no</a>');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/en-us` };
};

describe('ui route discovery', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startServer());
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  afterEach(() => jest.restoreAllMocks());

  describe('discoverRoutes', () => {
    it('lists same-site page routes found by following links, relative to the base url', async () => {
      const routes = await discoverRoutes({ baseUrl, maxRoutes: 40 });

      expect(routes).toEqual([
        '/classic',
        '/premium',
        '/classic/tours/great-britain',
        '/classic/tours/nile-jewel',
        '/premium/tours/rhine',
      ]);
    });

    it('stops at the route limit', async () => {
      const routes = await discoverRoutes({ baseUrl, maxRoutes: 3 });

      expect(routes).toEqual(['/classic', '/premium', '/classic/tours/great-britain']);
    });

    it('returns nothing when the base url does not answer', async () => {
      const routes = await discoverRoutes({ baseUrl: 'http://127.0.0.1:1/en-us', maxRoutes: 40 });

      expect(routes).toEqual([]);
    });
  });

  describe('isRouteMissing', () => {
    it.each([
      ['an existing route', '/classic', false],
      ['a route that already starts with the base path', '/en-us/classic', false],
      ['an unknown route', '/classic/tours/nope', true],
      ['a route that redirects to a missing page', '/redirected', true],
      ['a route that answers with a server error', '/broken', false],
    ])('reports %s as missing: %s', async (_name, route, expected) => {
      await expect(isRouteMissing({ baseUrl, route })).resolves.toBe(expected);
    });

    it('does not report a route missing when the server cannot be reached', async () => {
      await expect(isRouteMissing({ baseUrl: 'http://127.0.0.1:1/en-us', route: '/classic' })).resolves.toBe(false);
    });
  });
});
