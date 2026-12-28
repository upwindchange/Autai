import { streamText, isStepCount, tool } from "ai";
import { z } from "zod";
import { createIdGenerator } from "@ai-sdk/provider-utils";
import type { WebContents } from "electron";
import { complexModel } from "@agents/providers";
import {
  hasSuccessfulToolResult,
  writeSimulatedToolCallToStream,
  concurrentBatch,
  TIMEOUTS,
  isTimeoutError,
  type BatchStatusUpdate,
  type TaskStatus,
} from "@agents/utils";
import { navigateTool } from "@agents/tools/TabControlTools";
import {
  getFlattenDOMTool,
  type FlattenDOMResult,
} from "@agents/tools/DOMTools";
import { settingsService, SessionTabService } from "@/services";
import { i18n } from "@/i18n";
import { sendWarning } from "@/utils/messageUtils";
import type { SearchResultItem } from "./search-agent";
import type { ResearchQuery } from "./planner";
import log from "electron-log/main";
const logger = log.scope("research-result-extractor");
const generateId = createIdGenerator({ prefix: "call", size: 24 });

// ===== Result Types =====

export interface ExtractionResult {
  url: string;
  title: string;
  favicon?: string;
  summary: string;
  quotes: string[];
  relevant: boolean;
}

// ===== Schema =====

const extractionResultSchema = z.object({
  summary: z
    .string()
    .describe("Concise summary of the relevant information found"),
  quotes: z
    .array(z.string())
    .max(5)
    .describe(
      "Key verbatim quotes from the original text supporting the answer (up to 5)",
    ),
  relevant: z
    .boolean()
    .describe("Whether this page contained relevant information"),
});

// ===== Tool =====

const showExtractionResultTool = tool({
  description: "Return the extraction result from the web page",
  inputSchema: extractionResultSchema,
  execute: async (input) => {
    return input;
  },
});

// ===== System Prompt =====

const extractionPrompt = `You are a web content analyst. Extract relevant information from a web page to answer a research question.

## Your Task
Analyze the page content provided in the DOM and extract information relevant to the research focus.

## Instructions
1. Analyze the page content in the DOM
2. Extract information relevant to the research focus
3. Provide:
   - A concise summary of the relevant information found
   - Up to 5 key verbatim quotes from the original text that support the answer
   - Whether the page was actually relevant to the research focus

## Guidelines
- Focus only on information relevant to the research question
- Quotes should be exact text from the page, not paraphrased
- If the page is not relevant (e.g., paywall, error page, unrelated content), set relevant=false
- Summarize in a way that will be useful for composing a final answer
- Skip navigation menus, footers, ads, and boilerplate content
- If the page requires login or shows a consent form, set relevant=false

## Output
Call showExtractionResult with your analysis.`;

// ===== Helper: Direct tool execution with context =====

async function navigateTo(
  url: string,
  sessionId: string,
  activeTabId: string,
): Promise<void> {
  await navigateTool.execute!(
    { url },
    {
      toolCallId: generateId(),
      messages: [],
      context: { sessionId, activeTabId },
    },
  );
}

async function getFlattenDOM(
  sessionId: string,
  activeTabId: string,
): Promise<FlattenDOMResult> {
  const result = await getFlattenDOMTool.execute!(
    {},
    {
      toolCallId: generateId(),
      messages: [],
      context: { sessionId, activeTabId },
    },
  );
  return result as FlattenDOMResult;
}

// ===== Landed URL Resolution =====

const REDIRECT_WAIT_TIMEOUT_MS = 4000;

function parseHttpUrl(rawUrl: string | undefined): URL | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function isCustomSearchEngineUrl(parsed: URL): boolean {
  if (settingsService.settings.searchEngine !== "custom") return false;
  const template = settingsService.settings.customSearchEngine?.urlTemplate;
  if (!template) return false;
  try {
    const templateUrl = new URL(template.replace("%s", "query"));
    return (
      parsed.host === templateUrl.host &&
      parsed.pathname.replace(/\/+$/, "") ===
        templateUrl.pathname.replace(/\/+$/, "")
    );
  } catch {
    return false;
  }
}

/**
 * True when the URL is a search-engine redirect wrapper that is expected to
 * navigate away to the real destination (Google /goto, /url, /aclk, Bing /ck/a, etc.).
 */
function isSearchEngineRedirectWrapperUrl(rawUrl: string | undefined): boolean {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.replace(/\/+$/, "") || "/";

  if (/^(www\.)?google\.[a-z.]+$/.test(host)) {
    return path === "/url" || path === "/goto" || path === "/aclk";
  }
  if (/^(www\.|cn\.)?bing\.com$/.test(host)) {
    return path === "/ck/a" || path === "/aclick";
  }
  if (/^(www\.)?duckduckgo\.com$/.test(host)) {
    return path === "/l";
  }
  if (/^(www\.|m\.)?baidu\.com$/.test(host)) {
    return path === "/link";
  }
  if (/^(www\.)?sogou\.com$/.test(host)) {
    return path === "/link";
  }
  return false;
}

/**
 * True when the URL is a search-engine SERP, redirect wrapper, CAPTCHA, or
 * consent page rather than an actual destination site.
 */
function isSearchEnginePageUrl(rawUrl: string | undefined): boolean {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.replace(/\/+$/, "") || "/";

  if (/^(www\.|consent\.)?google\.[a-z.]+$/.test(host)) {
    return (
      host.startsWith("consent.") ||
      path === "/search" ||
      path === "/url" ||
      path === "/goto" ||
      path === "/aclk" ||
      path === "/sorry" ||
      path === "/sorry/index" ||
      path === "/consent" ||
      path === "/capture" ||
      path.startsWith("/httpservice/")
    );
  }
  if (/^(www\.|cn\.)?bing\.com$/.test(host)) {
    return (
      path === "/search" ||
      path === "/ck/a" ||
      path === "/aclick" ||
      path === "/images/search"
    );
  }
  if (/^(www\.)?duckduckgo\.com$/.test(host)) {
    return path === "/" || path === "/l" || path === "/html";
  }
  if (/^(www\.|m\.)?baidu\.com$/.test(host)) {
    return path === "/s" || path === "/link" || path === "/baidu.php";
  }
  if (/^(www\.)?sogou\.com$/.test(host)) {
    return path === "/web" || path === "/link";
  }
  if (host === "search.brave.com") {
    return path === "/search";
  }
  return isCustomSearchEngineUrl(parsed);
}

function isValidDestinationUrl(rawUrl: string | undefined): rawUrl is string {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return false;
  return !isSearchEnginePageUrl(rawUrl);
}

/**
 * When loadURL finishes on a search-engine redirect wrapper (e.g. Google's
 * JS-redirect /goto page), wait briefly for the redirect to commit and the
 * destination page to finish loading. No-op when not on a redirect wrapper.
 */
async function waitForRedirectIfNeeded(
  webContents: WebContents,
): Promise<void> {
  if (webContents.isDestroyed()) return;

  const initialUrl = webContents.getURL();
  if (!isSearchEngineRedirectWrapperUrl(initialUrl)) return;

  const { promise, resolve } = Promise.withResolvers<void>();
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    webContents.removeListener("did-navigate", onNavigate);
    webContents.removeListener("did-redirect-navigation", onRedirect);
    webContents.removeListener("did-finish-load", onFinishLoad);
    webContents.removeListener("did-fail-load", onFailLoad);
    resolve();
  };

  const checkSettled = () => {
    if (webContents.isDestroyed()) {
      finish();
      return;
    }
    const currentUrl = webContents.getURL();
    if (
      !isSearchEngineRedirectWrapperUrl(currentUrl) &&
      !webContents.isLoadingMainFrame()
    ) {
      finish();
    }
  };

  const onNavigate = () => checkSettled();
  const onRedirect = (
    details: Electron.Event<Electron.WebContentsDidRedirectNavigationEventParams>,
  ) => {
    if (details.isMainFrame) checkSettled();
  };
  const onFinishLoad = () => checkSettled();
  const onFailLoad = (
    _event: Electron.Event,
    _errorCode: number,
    _errorDescription: string,
    _validatedURL: string,
    isMainFrame: boolean,
  ) => {
    if (isMainFrame) finish();
  };

  const timer = setTimeout(finish, REDIRECT_WAIT_TIMEOUT_MS);
  webContents.on("did-navigate", onNavigate);
  webContents.on("did-redirect-navigation", onRedirect);
  webContents.on("did-finish-load", onFinishLoad);
  webContents.on("did-fail-load", onFailLoad);

  checkSettled();
  return promise;
}

// ===== Single Extraction =====

async function executeSingleExtraction(
  searchResult: SearchResultItem,
  focusDescription: string,
  sessionId: string,
  tabId: string,
  sessionTabService: SessionTabService,
  signal?: AbortSignal,
): Promise<ExtractionResult> {
  logger.debug("Extracting from URL", {
    url: searchResult.url,
    title: searchResult.title,
  });

  try {
    await navigateTo(searchResult.url, sessionId, tabId);

    // Set this tab as active and visible
    const state = sessionTabService.getSessionTabState(sessionId);
    if (state) state.activeTabId = tabId;
    await sessionTabService.setBackendVisibility(tabId, true);

    const tab = sessionTabService.getTab(tabId);
    if (tab && !tab.webContents.isDestroyed()) {
      await waitForRedirectIfNeeded(tab.webContents);
    }

    const domResult = await getFlattenDOM(sessionId, tabId);
    const webContents =
      tab && !tab.webContents.isDestroyed() ? tab.webContents : null;
    const liveUrl = domResult.url ?? (webContents?.getURL() || "");
    const liveTitle = domResult.title ?? (webContents?.getTitle() || "");
    const liveFavicon =
      domResult.faviconUrl ??
      sessionTabService.getTabMetadata(tabId)?.faviconUrl;

    // Prefer the committed URL from Electron (which reflects all HTTP and JS
    // redirects). Reject error pages and pages stuck on search-engine wrappers,
    // SERPs, CAPTCHAs, or consent screens so we never present a bogus
    // search-engine citation.
    const landedUrl =
      isValidDestinationUrl(liveUrl) ? liveUrl
      : !liveUrl && isValidDestinationUrl(searchResult.url) ? searchResult.url
      : null;

    if (!landedUrl) {
      logger.debug("Skipping extraction — did not land on destination URL", {
        requestedUrl: searchResult.url,
        landedUrl: liveUrl,
      });
      return {
        url: searchResult.url,
        title: searchResult.title,
        summary: i18n.t("agents.extractionFailed", {
          error: `Landed on non-destination URL: ${liveUrl || "unknown"}`,
        }),
        quotes: [],
        relevant: false,
      };
    }

    const cleanedLiveTitle = liveTitle.trim();
    const resolvedTitle =
      cleanedLiveTitle && cleanedLiveTitle !== landedUrl ?
        cleanedLiveTitle
      : searchResult.title;
    const resolvedFavicon =
      liveFavicon && /^(https?:|data:image\/)/i.test(liveFavicon) ?
        liveFavicon
      : undefined;

    const truncatedDom =
      domResult.representation.length > 60000 ?
        domResult.representation.slice(0, 60000) +
        "\n\n[... content truncated ...]"
      : domResult.representation;

    logger.debug("DOM received for extraction", {
      url: landedUrl,
      title: resolvedTitle,
      hasFavicon: Boolean(resolvedFavicon),
      domLength: domResult.representation.length,
      truncatedLength: truncatedDom.length,
    });

    const extractionResult = streamText({
      model: complexModel().model,
      messages: [
        {
          role: "user",
          content: `Research focus: "${focusDescription}"\nSource URL: ${landedUrl}\nSource title: ${resolvedTitle}\n\nPage DOM:\n${truncatedDom}`,
        },
      ],
      instructions: extractionPrompt,
      tools: {
        showExtractionResult: showExtractionResultTool,
      },
      toolChoice: {
        type: "tool",
        toolName: "showExtractionResult",
      },
      stopWhen: [
        hasSuccessfulToolResult("showExtractionResult"),
        isStepCount(10),
      ],
      maxRetries: settingsService.settings.maxRetries,
      timeout: TIMEOUTS.actionExecution,
      abortSignal: signal,
      telemetry: {
        isEnabled: settingsService.settings.langfuse.enabled,
        functionId: "research-result-extraction",
      },
    });

    const steps = await extractionResult.steps;
    const toolResult = steps
      .flatMap((s) => s.toolResults ?? [])
      .find(
        (tr) =>
          tr.toolName === "showExtractionResult" && tr.type === "tool-result",
      );

    if (toolResult) {
      const output = toolResult.output as Omit<
        ExtractionResult,
        "url" | "title" | "favicon"
      >;
      logger.debug("Extraction complete", {
        url: landedUrl,
        title: resolvedTitle,
        hasFavicon: Boolean(resolvedFavicon),
        relevant: output.relevant,
      });
      return {
        url: landedUrl,
        title: resolvedTitle,
        ...(resolvedFavicon && { favicon: resolvedFavicon }),
        summary: output.summary,
        quotes: output.quotes,
        relevant: output.relevant,
      };
    }

    logger.warn("No extraction result for URL", {
      url: searchResult.url,
      stepCount: steps.length,
      stepTypes: steps
        .flatMap((s) => s.toolResults ?? [])
        .map((tr) => ({
          toolName: tr.toolName,
          type: tr.type,
        })),
    });

    return {
      url: searchResult.url,
      title: searchResult.title,
      summary: i18n.t("agents.extractionLlmFailed"),
      quotes: [],
      relevant: false,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error("Extraction failed for URL", {
      url: searchResult.url,
      error: errorMessage,
    });

    if (isTimeoutError(error)) {
      sendWarning(
        i18n.t("agents.timeoutErrorTitle"),
        i18n.t("agents.timeoutErrorBody"),
      );
    } else {
      sendWarning(
        i18n.t("agents.extractionErrorTitle"),
        i18n.t("agents.extractionErrorBody", {
          title: searchResult.title,
          error: errorMessage,
        }),
      );
    }

    return {
      url: searchResult.url,
      title: searchResult.title,
      summary: i18n.t("agents.extractionFailed", {
        error: errorMessage,
      }),
      quotes: [],
      relevant: false,
    };
  }
}

// ===== Main Exported Function =====

export async function extractResultsFromUrls(
  searchResults: SearchResultItem[],
  researchFocus: ResearchQuery[],
  sessionId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  writer: { write: (chunk: any) => void },
  planId?: string,
  signal?: AbortSignal,
): Promise<ExtractionResult[]> {
  const sessionTabService = SessionTabService.getInstance();
  const focusDescription = researchFocus.map((q) => q.focus).join("; ");
  const extractionPlanId = planId ?? `research-extraction-${sessionId}`;

  // Destroy all existing session tabs
  await sessionTabService.destroyAllTabs(sessionId);

  // Create one tab per search result
  for (let i = 0; i < searchResults.length; i++) {
    await sessionTabService.createTab({ sessionId });
  }
  const tabIds = sessionTabService.getTabsForSession(sessionId);

  try {
    const concurrency = settingsService.settings.maxParallelAgents ?? 2;
    const taskStatuses: TaskStatus[] = searchResults.map(() => "pending");

    const buildTodos = () =>
      searchResults.map((sr, idx) => ({
        id: `${extractionPlanId}-${idx}`,
        label: i18n.t("agents.readLabel", { title: sr.title }),
        status: taskStatuses[idx],
        description: sr.url,
      }));

    const emitStatus = () => {
      writeSimulatedToolCallToStream({
        writer,
        toolCallId: extractionPlanId,
        toolName: "plan",
        input: {
          title: i18n.t("agents.extractingTitle"),
          description: i18n.t("agents.extractingDescription"),
          todos: buildTodos(),
        },
        output: {
          id: extractionPlanId,
          title: i18n.t("agents.extractingTitle"),
          description: i18n.t("agents.extractingDescription"),
          todos: buildTodos(),
        },
      });
    };

    // Emit initial "pending" state for all
    emitStatus();

    // Run extractions with bounded concurrency and per-task status
    const settledResults = await concurrentBatch(
      tabIds.map((tabId, i) => ({
        index: i,
        execute: () =>
          executeSingleExtraction(
            searchResults[i],
            focusDescription,
            sessionId,
            tabId,
            sessionTabService,
            signal,
          ),
      })),
      concurrency,
      (update: BatchStatusUpdate) => {
        taskStatuses[update.index] = update.status;
        emitStatus();
      },
    );

    // Collect results
    const allExtractions: ExtractionResult[] = [];
    for (let i = 0; i < settledResults.length; i++) {
      const result = settledResults[i];
      if (result.status === "fulfilled") {
        allExtractions.push(result.value);
      } else {
        const errorMessage =
          result.reason instanceof Error ?
            result.reason.message
          : String(result.reason);
        logger.error("Parallel extraction failed", {
          url: searchResults[i].url,
          error: errorMessage,
        });
        sendWarning(
          i18n.t("agents.extractionErrorTitle"),
          i18n.t("agents.extractionErrorBody", {
            title: searchResults[i].title,
            error: errorMessage,
          }),
        );
        allExtractions.push({
          url: searchResults[i].url,
          title: searchResults[i].title,
          summary: i18n.t("agents.extractionGenericFailed", {
            error: errorMessage,
          }),
          quotes: [],
          relevant: false,
        });
      }
    }

    return allExtractions;
  } finally {
    // Destroy ALL tabs
    await sessionTabService.destroyAllTabs(sessionId);
  }
}
