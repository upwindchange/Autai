import { z } from "zod";

// Define tool parameter schemas that can be shared
export const calculateToolSchema = z.object({
  expression: z.string(),
});

export const presentSourcesToolSchema = z.object({
  sources: z
    .array(
      z.object({
        url: z.string().describe("Source URL"),
        title: z
          .string()
          .optional()
          .describe("Display title (defaults to domain)"),
        favicon: z
          .string()
          .optional()
          .describe("Favicon URL of the source website"),
      }),
    )
    .min(1)
    .describe("Sources to present to the user"),
});

// HITL tool input schemas shared between main (tool definitions) and renderer
// (tool-card validation). Keeping one contract prevents the UI from rendering
// partial/invalid streamed arguments.
export const requestHumanInterventionInputSchema = z.object({
  reason: z
    .string()
    .min(1)
    .describe(
      "Why human intervention is needed (e.g., 'Login required', 'CAPTCHA must be solved')",
    ),
  instructions: z
    .string()
    .optional()
    .describe(
      "Specific instructions for the user on what to do in the browser",
    ),
  buttonLabel: z
    .string()
    .optional()
    .describe('Label for the confirmation button. Default: "Done"'),
});

export const requestUserInputInputSchema = z.object({
  question: z.string().min(1).describe("The question to ask the user"),
  context: z
    .string()
    .optional()
    .describe("Why this information is needed (shown as secondary text)"),
  placeholder: z
    .string()
    .optional()
    .describe("Placeholder text for the input field"),
  buttonLabel: z
    .string()
    .optional()
    .describe('Label for the submit button. Default: "Submit"'),
});

export const requestOptionListInputSchema = z.object({
  prompt: z
    .string()
    .min(1)
    .describe("A question or prompt describing what the user is choosing"),
  options: z
    .array(
      z.object({
        id: z.string().min(1).describe("Unique identifier for this option"),
        label: z.string().min(1).describe("Display text for this option"),
        description: z
          .string()
          .optional()
          .describe("Secondary text explaining this option"),
        disabled: z
          .boolean()
          .optional()
          .describe("Whether this option is non-selectable"),
      }),
    )
    .min(1)
    .max(8)
    .describe("The options to present (max 8 for readability)"),
  selectionMode: z
    .enum(["single", "multi"])
    .optional()
    .describe('Selection mode. Default: "single"'),
  minSelections: z
    .number()
    .min(0)
    .optional()
    .describe("Minimum selections required (default: 1)"),
  maxSelections: z
    .number()
    .min(1)
    .optional()
    .describe("Maximum selections allowed (multi-select only)"),
  defaultValue: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe("Pre-selected option ID(s)"),
});

export const requestQuestionFlowInputSchema = z.object({
  prompt: z
    .string()
    .min(1)
    .describe("A description of what the user is choosing across all steps"),
  steps: z
    .array(
      z.object({
        id: z.string().min(1).describe("Unique identifier for this step"),
        title: z.string().min(1).describe("Title displayed for this step"),
        description: z
          .string()
          .optional()
          .describe("Secondary text explaining this step"),
        options: z
          .array(
            z.object({
              id: z
                .string()
                .min(1)
                .describe("Unique identifier for this option"),
              label: z.string().min(1).describe("Display text"),
              description: z
                .string()
                .optional()
                .describe("Secondary text explaining this option"),
              disabled: z
                .boolean()
                .optional()
                .describe("Whether this option is non-selectable"),
            }),
          )
          .min(1)
          .max(8)
          .describe("Options for this step (max 8)"),
        selectionMode: z
          .enum(["single", "multi"])
          .optional()
          .describe('Selection mode. Default: "single"'),
      }),
    )
    .min(1)
    .max(5)
    .describe("Steps to present (max 5)"),
});

// Type inference for parameters and results
export type CalculateToolParams = z.infer<typeof calculateToolSchema>;
export type CalculateToolResult = number | string; // mathjs result or error string

// Union types for all tools
export type ToolParams = { name: "calculate"; params: CalculateToolParams };

export type ToolResults = { name: "calculate"; result: CalculateToolResult };

// Tool names as const
export const TOOL_NAMES = {
  CALCULATE: "calculate",
} as const;

export type ToolName = (typeof TOOL_NAMES)[keyof typeof TOOL_NAMES];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function repairZodInput<T>(data: any, schema: z.ZodSchema<T>): T {
  // First attempt: direct validation
  const result = schema.safeParse(data);
  if (result.success) {
    return result.data;
  }

  // If validation fails, attempt to repair the data
  const repairedData = recursiveRepairData(data, schema);

  // Try validation again with repaired data
  const repairedResult = schema.safeParse(repairedData);
  if (repairedResult.success) {
    return repairedResult.data;
  }

  // If repair fails, return the original data (will likely cause UI error but preserves behavior)
  return data;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function recursiveRepairData(data: any, schema: z.ZodTypeAny): any {
  // Handle null/undefined
  if (data === null || data === undefined) {
    return data;
  }

  // Handle primitive types
  if (schema instanceof z.ZodString) {
    if (typeof data === "string") return data;
    return String(data);
  }

  if (schema instanceof z.ZodNumber) {
    if (typeof data === "number") return data;
    const num = Number(data);
    return isNaN(num) ? 0 : num;
  }

  if (schema instanceof z.ZodBoolean) {
    if (typeof data === "boolean") return data;
    return Boolean(data);
  }

  // Handle arrays
  if (schema instanceof z.ZodArray) {
    if (!Array.isArray(data)) {
      // Try to parse as JSON string
      if (typeof data === "string") {
        try {
          const parsed = JSON.parse(data);
          if (Array.isArray(parsed)) {
            data = parsed;
          } else {
            // Wrap in array if it's a single object
            data = [parsed];
          }
        } catch {
          // If parsing fails, treat as empty array
          return [];
        }
      } else {
        // Wrap non-array in array
        data = [data];
      }
    }

    // Recursively repair each array element
    return data.map((item: unknown) =>
      recursiveRepairData(item, schema.element as z.ZodTypeAny),
    );
  }

  // Handle objects
  if (schema instanceof z.ZodObject) {
    if (typeof data !== "object" || data === null) {
      // Try to parse as JSON string
      if (typeof data === "string") {
        try {
          data = JSON.parse(data);
        } catch {
          // If parsing fails, return empty object
          return {};
        }
      } else {
        return {};
      }
    }

    const result: Record<string, unknown> = {};

    // Use the correct Zod API to get the shape
    const shape = schema.shape;

    for (const [key, fieldSchema] of Object.entries(shape)) {
      result[key] = recursiveRepairData(data[key], fieldSchema as z.ZodTypeAny);
    }

    return result;
  }

  // Handle unions (like z.optional, z.nullable)
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodOptional) {
    const options =
      schema instanceof z.ZodUnion ?
        schema.def.options
      : [schema.def.innerType];

    // Try each option until one works
    for (const option of options) {
      try {
        const repaired = recursiveRepairData(data, option as z.ZodTypeAny);
        if (repaired !== undefined && repaired !== null) {
          return repaired;
        }
      } catch {
        // Continue to next option
      }
    }

    return data;
  }

  // Default: return as-is
  return data;
}
