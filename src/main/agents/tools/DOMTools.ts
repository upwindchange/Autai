import { tool } from "ai";
import { z } from "zod";
import { toolContextSchema } from "./types/context";
import { SessionTabService } from "@/services";
import { PQueueManager } from "@agents/utils";

import type { DOMService } from "@/services";

// ===== Shared Helper =====

async function ensureFreshDOM(
  sessionTabService: SessionTabService,
  domService: DOMService,
  tabId: string,
): Promise<void> {
  const stats = domService.simplifiedDOMState?.stats;
  const changeTime = sessionTabService.getTabMetadata(tabId)?.timestamp || 0;
  const detectTime = stats?.timestamp || 0;

  if (
    detectTime <= changeTime ||
    !domService.simplifiedDOMState?.flattenedDOM
  ) {
    await domService.buildSimplifiedDOMTree();
  }
}

// ===== Result Types =====

/**
 * DOM tool results
 */
export interface DOMTreeResult {
  tabId: string;
  newNodesCount: number;
  totalNodesCountChange: number;
  error?: string;
}

export interface FlattenDOMResult {
  tabId: string;
  representation: string;
  url?: string;
  title?: string;
  faviconUrl?: string;
  error?: string;
}

// Get DOM Tree Tool
export const getDOMTreeTool = tool({
  description:
    "Extract DOM tree with intelligent change detection to identify if the page has changed since last analysis",
  inputSchema: z.object({}),
  contextSchema: toolContextSchema,
  execute: async (_input, { context }) => {
    if (!context.activeTabId) {
      throw new Error(
        "No active tab in context. " +
          "Ensure tab selection has run before calling this tool.",
      );
    }

    return await PQueueManager.getInstance().add(
      async () => {
        const sessionTabService = SessionTabService.getInstance();
        const domService = sessionTabService.getDomService(
          context.activeTabId!,
        );

        if (!domService) {
          const result: DOMTreeResult = {
            tabId: context.activeTabId!,
            newNodesCount: 0,
            totalNodesCountChange: 0,
            error:
              "Error: DOM service not found. Please ensure the browser tab is still active.",
          };
          return result;
        }

        await ensureFreshDOM(
          sessionTabService,
          domService,
          context.activeTabId!,
        );

        const stats = domService.simplifiedDOMState?.stats;
        return {
          tabId: context.activeTabId!,
          newNodesCount: stats?.newSimplifiedNodesCount || 0,
          totalNodesCountChange: stats?.simplifiedNodesCountChange || 0,
        };
      },
      {
        timeout: 45000,
      },
    );
  },
});

// Get Flatten DOM Tool
export const getFlattenDOMTool = tool({
  description:
    "Generate an LLM-optimized textual representation of the DOM tree root node",
  inputSchema: z.object({}),
  contextSchema: toolContextSchema,
  execute: async (_input, { context }) => {
    if (!context.activeTabId) {
      throw new Error(
        "No active tab in context. " +
          "Ensure tab selection has run before calling this tool.",
      );
    }

    return await PQueueManager.getInstance().add(
      async () => {
        const sessionTabService = SessionTabService.getInstance();
        const domService = sessionTabService.getDomService(
          context.activeTabId!,
        );

        if (!domService) {
          const response: FlattenDOMResult = {
            tabId: context.activeTabId!,
            representation:
              "Error: DOM service not found. Please ensure the browser tab is still active.",
            error: "DOM service not found",
          };
          return response;
        }

        // Generate representation using the root node
        await ensureFreshDOM(
          sessionTabService,
          domService,
          context.activeTabId!,
        );

        const representation =
          domService.simplifiedDOMState?.flattenedDOM ||
          "No DOM tree available";

        const tab = sessionTabService.getTab(context.activeTabId!);
        const webContents =
          tab && !tab.webContents.isDestroyed() ? tab.webContents : null;
        const url = webContents?.getURL() || undefined;
        const title = webContents?.getTitle() || undefined;
        const faviconUrl =
          sessionTabService.getTabMetadata(context.activeTabId!)?.faviconUrl;

        const response: FlattenDOMResult = {
          tabId: context.activeTabId!,
          representation,
          ...(url && { url }),
          ...(title && { title }),
          ...(faviconUrl && { faviconUrl }),
        };
        return response;
      },
      {
        timeout: 45000,
      },
    );
  },
});

// Export all tools as an object for AI SDK
export const domTools = {
  getDOMTree: getDOMTreeTool,
  getFlattenDOM: getFlattenDOMTool,
};
