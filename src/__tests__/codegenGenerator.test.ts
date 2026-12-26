import { PlaywrightGenerator } from '../tools/codegen/generator';
import { CodegenAction, CodegenSession } from '../tools/codegen/types';
import * as ts from 'typescript';

interface CapturedTest {
  name: string;
  fn: (fixtures: { page: any; context: any }) => Promise<void>;
}

async function generateAndExecute(actions: CodegenAction[]) {
  const generator = new PlaywrightGenerator();
  const session: CodegenSession = {
    id: 'session-123',
    startTime: Date.now(),
    actions,
  };

  const { testCode } = await generator.generateTest(session);

  const transpiled = ts.transpileModule(testCode, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    reportDiagnostics: true,
  });

  const errorDiagnostics = (transpiled.diagnostics || []).filter(
    d => d.category === ts.DiagnosticCategory.Error
  );
  if (errorDiagnostics.length > 0) {
    throw new Error(
      'Generated test has TypeScript syntax errors: ' +
        errorDiagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('; ')
    );
  }

  const captured: CapturedTest[] = [];
  const mockTest = (name: string, fn: CapturedTest['fn']) => {
    captured.push({ name, fn });
  };

  const moduleFactory = new Function('require', 'exports', transpiled.outputText);
  const fakeRequire = (id: string) => {
    if (id === '@playwright/test') {
      return { test: mockTest, expect };
    }
    throw new Error(`Unexpected require in generated test: ${id}`);
  };
  moduleFactory(fakeRequire, {});

  expect(captured.length).toBe(1);

  // Mock only real Playwright Page APIs used by generated code. Note that
  // BrowserContext intentionally has no setUserAgent method in Playwright.
  const mockResponse = {
    ok: jest.fn().mockReturnValue(true),
    text: jest.fn().mockResolvedValue('payload body containing expected-value'),
  };
  const page = {
    goto: jest.fn().mockResolvedValue(undefined),
    fill: jest.fn().mockResolvedValue(undefined),
    click: jest.fn().mockResolvedValue(undefined),
    hover: jest.fn().mockResolvedValue(undefined),
    selectOption: jest.fn().mockResolvedValue(undefined),
    screenshot: jest.fn().mockResolvedValue(Buffer.from('png')),
    setExtraHTTPHeaders: jest.fn().mockResolvedValue(undefined),
    // Playwright's waitForResponse returns a Promise<Response>.
    waitForResponse: jest.fn().mockResolvedValue(mockResponse),
  };
  const context: Record<string, unknown> = {
    close: jest.fn().mockResolvedValue(undefined),
  };

  await captured[0].fn({ page, context });

  return { testCode, page, context, mockResponse };
}

function action(toolName: string, parameters: Record<string, unknown>): CodegenAction {
  return { toolName, parameters, timestamp: Date.now() };
}

describe('PlaywrightGenerator generated test execution', () => {
  it('awaits the pending response promise before asserting body and status', async () => {
    const { page, mockResponse } = await generateAndExecute([
      action('playwright_expect_response', { id: 'apiData', url: '**/api/data' }),
      action('playwright_click', { selector: '#load' }),
      action('playwright_assert_response', { id: 'apiData', value: 'expected-value' }),
      action('playwright_assert_response', { id: 'apiData' }),
    ]);

    expect(page.click).toHaveBeenCalledWith('#load');
    expect(page.waitForResponse).toHaveBeenCalledWith('**/api/data');
    expect(mockResponse.text).toHaveBeenCalled();
    expect(mockResponse.ok).toHaveBeenCalled();
  });

  it('sets the User-Agent header with a real Playwright API instead of context.setUserAgent', async () => {
    const { testCode, page } = await generateAndExecute([
      action('playwright_custom_user_agent', { userAgent: 'CustomAgent/1.0' }),
    ]);

    expect(testCode).not.toContain('context.setUserAgent');
    expect(page.setExtraHTTPHeaders).toHaveBeenCalledWith({ 'User-Agent': 'CustomAgent/1.0' });
  });

  it('escapes quotes, backslashes and newlines in recorded parameters', async () => {
    const fillValue = "O'Brien \\ path\nnext line";
    const selectValue = "Côte d'Ivoire";
    const { page } = await generateAndExecute([
      action('playwright_navigate', { url: "https://example.com/?q=it's", waitUntil: 'load' }),
      action('playwright_fill', { selector: '#name', value: fillValue }),
      action('playwright_select', { selector: '#country', value: selectValue }),
    ]);

    expect(page.goto).toHaveBeenCalledWith("https://example.com/?q=it's", { waitUntil: 'load' });
    expect(page.fill).toHaveBeenCalledWith('#name', fillValue);
    expect(page.selectOption).toHaveBeenCalledWith('#country', selectValue);
  });

  it('produces valid variable names for arbitrary response ids', async () => {
    const { testCode } = await generateAndExecute([
      action('playwright_expect_response', { id: 'api-users', url: '**/users' }),
      action('playwright_assert_response', { id: 'api-users' }),
    ]);

    expect(testCode).not.toContain('api-usersResponse');
  });

  it('emits a flat screenshot options object when fullPage is enabled', async () => {
    const { page } = await generateAndExecute([
      action('playwright_screenshot', { name: 'home', fullPage: true }),
    ]);

    expect(page.screenshot).toHaveBeenCalledWith({ path: 'home.png', fullPage: true });
  });
});
