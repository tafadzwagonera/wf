const fs = require('fs');
const path = require('path');

const EXIT_BAD_ARGS = 2;
const EXIT_NO_PLAYWRIGHT = 3;
const EXIT_NO_BROWSER = 4;
const VIEWPORT = { width: 1280, height: 800 };
const ACTION_TIMEOUT_MS = 10000;

const fail = (code, message) => {
  console.error(message);
  process.exit(code);
};

const firstLine = error => String(error.message).split('\n')[0];

const loadPlaywright = () => {
  const root = process.env.WF_PLAYWRIGHT_ROOT || process.cwd();
  try {
    return require(require.resolve('playwright', { paths: [root] }));
  } catch (error) {
    return fail(EXIT_NO_PLAYWRIGHT, `Playwright could not be resolved from ${root}: ${error.message}`);
  }
};

const readInput = file => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return fail(EXIT_BAD_ARGS, `Cannot read scenario file ${file}: ${error.message}`);
  }
};

const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2));

const locate = (page, selector) => page.locator(selector).first();

const expectText = async (page, step) => {
  const scope = step.selector ? locate(page, step.selector) : page.locator('body');
  await scope.getByText(step.text).first().waitFor();
  const content = await scope.innerText();
  if (!content.includes(step.text)) throw new Error(`Text not found: ${step.text}`);
};

const expectVisible = async (page, selector) => {
  if (!(await locate(page, selector).isVisible())) throw new Error(`Not visible: ${selector}`);
};

const capture = async (page, dir, suffix) => {
  const screenshot = `screenshot-${suffix}.png`;
  const snapshot = `snapshot-${suffix}.txt`;
  await page.screenshot({ path: path.join(dir, screenshot) });
  fs.writeFileSync(path.join(dir, snapshot), await page.locator('body').ariaSnapshot());
  return { screenshot, snapshot };
};

const press = (page, step) =>
  step.selector ? locate(page, step.selector).press(step.key) : page.keyboard.press(step.key);

const takeScreenshot = (page, step, ctx) => {
  ctx.shots += 1;
  return capture(page, ctx.dir, String(ctx.shots));
};

const resolveRouteUrl = (baseUrl, route) => {
  const { origin, pathname } = new URL(baseUrl);
  const basePath = pathname.replace(/\/$/, '');
  const repeatsBasePath = basePath !== '' && (route === basePath || route.startsWith(`${basePath}/`));
  return repeatsBasePath ? origin + route : baseUrl + route;
};

const stepRunners = {
  goto: (page, step, ctx) => page.goto(resolveRouteUrl(ctx.baseUrl, step.route)),
  click: (page, step) => locate(page, step.selector).click(),
  fill: (page, step) => locate(page, step.selector).fill(step.value),
  press,
  expectText,
  expectVisible: (page, step) => expectVisible(page, step.selector),
  screenshot: takeScreenshot,
};

const runStep = async (page, step, index, ctx) => {
  const result = { index, action: step.action, status: 'passed' };
  try {
    const files = await stepRunners[step.action](page, step, ctx);
    if (files && files.screenshot) Object.assign(result, files);
  } catch (error) {
    Object.assign(result, { status: 'failed', error: firstLine(error) });
  }
  return result;
};

const dismissOverlay = async overlay => {
  const element = await overlay.elementHandle({ timeout: ACTION_TIMEOUT_MS });
  await element.click({ timeout: ACTION_TIMEOUT_MS }).catch(() => undefined);
  await element.waitForElementState('hidden', { timeout: ACTION_TIMEOUT_MS }).catch(() => undefined);
};

const registerOverlayHandlers = async (page, selectors) => {
  for (const selector of selectors) {
    await page.addLocatorHandler(locate(page, selector), dismissOverlay, { noWaitAfter: true });
  }
};

const runSteps = async (page, scenario, ctx, steps) => {
  const opening = await runStep(page, { action: 'goto', route: scenario.route }, 0, ctx);
  if (opening.status === 'failed') steps.push(opening);
  for (const [index, step] of scenario.steps.entries()) steps.push(await runStep(page, step, index + 1, ctx));
};

const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const attachConsole = (page, entries) => {
  page.on('console', message => entries.push({ type: message.type(), text: message.text() }));
  page.on('pageerror', error => entries.push({ type: 'pageerror', text: error.message }));
  page.on('requestfailed', request => entries.push({ type: 'requestfailed', text: request.url() }));
};

const finalCapture = async (page, dir) => {
  try {
    const files = await capture(page, dir, 'final');
    return { finalScreenshot: files.screenshot, finalSnapshot: files.snapshot };
  } catch {
    return {};
  }
};

const scenarioStatus = (outcome, steps) => {
  if (outcome === 'timeout') return 'timeout';
  return steps.some(step => step.status === 'failed') ? 'failed' : 'passed';
};

const openPage = async (browser, entries) => {
  const context = await browser.newContext({ viewport: VIEWPORT });
  context.setDefaultTimeout(ACTION_TIMEOUT_MS);
  const page = await context.newPage();
  attachConsole(page, entries);
  return { context, page };
};

const executeScenario = async (page, scenario, input, dir) => {
  const steps = [];
  const ctx = { baseUrl: input.baseUrl, dismissSelectors: input.dismissSelectors ?? [], dir, shots: 0 };
  await registerOverlayHandlers(page, ctx.dismissSelectors);
  const outcome = await withTimeout(runSteps(page, scenario, ctx, steps), input.scenarioTimeoutMs);
  return { outcome, steps };
};

const runScenario = async (browser, scenario, input, outDir) => {
  const dir = path.join(outDir, scenario.slug);
  fs.mkdirSync(dir, { recursive: true });
  const entries = [];
  const { context, page } = await openPage(browser, entries);
  const started = Date.now();
  const { outcome, steps } = await executeScenario(page, scenario, input, dir);
  writeJson(path.join(dir, 'console.json'), entries);
  const finals = await finalCapture(page, dir);
  const { name, slug, route } = scenario;
  const status = scenarioStatus(outcome, steps);
  writeJson(path.join(dir, 'result.json'), { name, slug, route, durationMs: Date.now() - started, status, steps, ...finals });
  await context.close().catch(() => undefined);
};

const warmUp = async (browser, input) => {
  const { context, page } = await openPage(browser, []);
  const urls = [input.baseUrl, ...input.scenarios.map(scenario => resolveRouteUrl(input.baseUrl, scenario.route))];
  const visitAll = async () => {
    for (const url of urls) await page.goto(url, { timeout: input.scenarioTimeoutMs }).catch(() => undefined);
  };
  await withTimeout(visitAll(), input.scenarioTimeoutMs);
  await context.close().catch(() => undefined);
};

const launch = async playwright => {
  try {
    return await playwright.chromium.launch();
  } catch (error) {
    return fail(EXIT_NO_BROWSER, `Chromium failed to launch: ${error.message}`);
  }
};

const main = async () => {
  const [scenarioFile, outDir] = process.argv.slice(2);
  if (!scenarioFile || !outDir) fail(EXIT_BAD_ARGS, 'Usage: ui-probe-driver.js <scenario-file> <out-dir>');
  const input = readInput(scenarioFile);
  const browser = await launch(loadPlaywright());
  await warmUp(browser, input);
  for (const scenario of input.scenarios) await runScenario(browser, scenario, input, outDir);
  await browser.close();
};

main().catch(error => fail(1, `ui-probe-driver crashed: ${error.stack || error.message}`));
