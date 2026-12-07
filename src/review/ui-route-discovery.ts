const PAGE_TIMEOUT_MS = 30_000;
const MAX_PAGES_VISITED = 10;
const HTTP_NOT_FOUND = 404;

const toBasePath = (baseUrl: string): string => new URL(baseUrl).pathname.replace(/\/$/, '');

export const resolveRouteUrl = ({ baseUrl, route }: { baseUrl: string; route: string }): string => {
  const basePath = toBasePath(baseUrl);
  const repeatsBasePath = basePath !== '' && (route === basePath || route.startsWith(`${basePath}/`));
  return repeatsBasePath ? new URL(baseUrl).origin + route : baseUrl + route;
};

const isPageRoute = (route: string): boolean =>
  route !== '/' && route.split('/').every(segment => !segment.startsWith('_') && !segment.includes('.'));

interface RouteLink {
  href: string;
  pageUrl: string;
  baseUrl: string;
}

const toRoute = ({ href, pageUrl, baseUrl }: RouteLink): string | undefined => {
  const target = new URL(href, pageUrl);
  const basePath = toBasePath(baseUrl);
  const insideBase = target.origin === new URL(baseUrl).origin
    && (basePath === '' || target.pathname === basePath || target.pathname.startsWith(`${basePath}/`));
  if (!insideBase) return undefined;
  const route = target.pathname.slice(basePath.length).replace(/(.)\/$/, '$1') || '/';
  return isPageRoute(route) ? route : undefined;
};

const fetchPage = async (url: string): Promise<{ html: string; finalUrl: string } | undefined> => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
    const isHtml = response.headers.get('content-type')?.includes('html') ?? false;
    if (!response.ok || !isHtml) return undefined;
    return { html: await response.text(), finalUrl: response.url };
  } catch {
    return undefined;
  }
};

const extractRoutes = ({ page, baseUrl }: { page: { html: string; finalUrl: string }; baseUrl: string }): string[] =>
  [...page.html.matchAll(/href="([^"]+)"/g)]
    .map(([, href]) => {
      try {
        return toRoute({ href, pageUrl: page.finalUrl, baseUrl });
      } catch {
        return undefined;
      }
    })
    .filter((route): route is string => route !== undefined);

interface CrawlState {
  baseUrl: string;
  maxRoutes: number;
  found: Set<string>;
  queue: string[];
  visited: Set<string>;
}

const absorbRoutes = (state: CrawlState, routes: string[]): void => {
  for (const route of routes) {
    if (state.found.size >= state.maxRoutes) return;
    state.found.add(route);
    const routeUrl = resolveRouteUrl({ baseUrl: state.baseUrl, route });
    if (!state.visited.has(routeUrl) && !state.queue.includes(routeUrl)) state.queue.push(routeUrl);
  }
};

const canContinue = (state: CrawlState): boolean =>
  state.queue.length > 0 && state.visited.size < MAX_PAGES_VISITED && state.found.size < state.maxRoutes;

export const discoverRoutes = async (
  { baseUrl, maxRoutes }: { baseUrl: string; maxRoutes: number },
): Promise<string[]> => {
  const state: CrawlState = { baseUrl, maxRoutes, found: new Set(), queue: [baseUrl], visited: new Set() };
  while (canContinue(state)) {
    const url = state.queue.shift();
    if (!url) break;
    state.visited.add(url);
    const page = await fetchPage(url);
    if (page) absorbRoutes(state, extractRoutes({ page, baseUrl }));
  }
  return [...state.found];
};

export const isRouteMissing = async ({ baseUrl, route }: { baseUrl: string; route: string }): Promise<boolean> => {
  try {
    const response = await fetch(resolveRouteUrl({ baseUrl, route }), { signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
    return response.status === HTTP_NOT_FOUND;
  } catch {
    return false;
  }
};
