import { type Toolkit, useToolArgsStatus } from "@assistant-ui/react";
import { useTranslation } from "react-i18next";
import type { ZodType } from "zod";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { httpClient } from "@/lib/httpClient";
import { ApprovalCard } from "@/components/tool-ui/approval-card";
import { InputCard } from "@/components/tool-ui/input-card";
import { OptionList } from "@/components/tool-ui/option-list";
import type { OptionListSelection } from "@/components/tool-ui/option-list";
import { QuestionFlow } from "@/components/tool-ui/question-flow/question-flow";
import {
  requestHumanInterventionInputSchema,
  requestOptionListInputSchema,
  requestQuestionFlowInputSchema,
  requestUserInputInputSchema,
} from "@shared/tools";

/**
 * Tool arguments stream in as partial JSON. Rendering a card before the
 * arguments are complete (or when the model produced invalid arguments) can
 * throw inside the renderer and, without an error boundary, unmount the whole
 * app. Validate against the same schema the backend tool uses and fall back to
 * a placeholder until the call is safe to render.
 */
function useValidatedArgs<T>(schema: ZodType<T>, args: unknown): T | null {
  const { argsStatus } = useToolArgsStatus();
  if (argsStatus !== "complete") return null;
  const parsed = schema.safeParse(args);
  return parsed.success ? parsed.data : null;
}

function ToolArgsPlaceholder({ running }: { running: boolean }) {
  const { t } = useTranslation("common");
  if (running) {
    return (
      <div className="flex items-center gap-2 rounded-xl border bg-card px-4 py-3 text-sm text-muted-foreground">
        <Spinner className="size-4" />
        <span>{t("btn.loading")}</span>
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">
      {t("tool.argsInvalid")}
    </div>
  );
}

export const hitlToolkit: Toolkit = {
  // User input tool - renders InputCard with textarea for text feedback
  requestUserInput: {
    type: "backend",
    render: ({ args, result, toolCallId, status }) => {
      const parsed = useValidatedArgs(requestUserInputInputSchema, args);
      if (!parsed) {
        return <ToolArgsPlaceholder running={status.type === "running"} />;
      }

      const cardProps = {
        id: toolCallId ?? "unknown",
        question: parsed.question,
        context: parsed.context,
        placeholder: parsed.placeholder,
        buttonLabel: parsed.buttonLabel ?? "Submit",
      };

      if (result) {
        const raw = result as Record<string, unknown>;
        const answer = typeof raw.answer === "string" ? raw.answer : "";
        const choice =
          answer.length > 0 ? ("submitted" as const) : ("cancelled" as const);
        return (
          <InputCard
            {...cardProps}
            choice={choice}
            answer={answer || undefined}
          />
        );
      }

      return (
        <InputCard
          {...cardProps}
          onSubmit={(answer) => {
            void httpClient.postCommand("/hitl/respond", {
              id: toolCallId,
              response: { answer },
            });
          }}
          onCancel={() => {
            void httpClient.postCommand("/hitl/respond", {
              id: toolCallId,
              response: { answer: "" },
            });
          }}
        />
      );
    },
  },

  // Human intervention tool - renders ApprovalCard asking user to act in browser
  requestHumanIntervention: {
    type: "backend",
    render: ({ args, result, toolCallId, status }) => {
      const parsed = useValidatedArgs(
        requestHumanInterventionInputSchema,
        args,
      );
      if (!parsed) {
        return <ToolArgsPlaceholder running={status.type === "running"} />;
      }

      const cardProps = {
        id: toolCallId ?? "unknown",
        title: parsed.reason,
        description: parsed.instructions,
        icon: "HandMetal",
        confirmLabel: parsed.buttonLabel ?? "Done",
        cancelLabel: "Skip",
      };

      if (result) {
        const choice =
          (result as Record<string, unknown>)?.completed === true ?
            ("approved" as const)
          : ("denied" as const);
        return <ApprovalCard {...cardProps} choice={choice} />;
      }

      return (
        <ApprovalCard
          {...cardProps}
          onConfirm={() => {
            void httpClient.postCommand("/hitl/respond", {
              id: toolCallId,
              response: {
                completed: true,
                message: "User completed the intervention",
              },
            });
          }}
          onCancel={() => {
            void httpClient.postCommand("/hitl/respond", {
              id: toolCallId,
              response: {
                completed: false,
                message: "User skipped the intervention",
              },
            });
          }}
        />
      );
    },
  },

  // Option list tool - renders OptionList (with built-in "Other" + inline textarea)
  requestOptionList: {
    type: "backend",
    render: ({ args, result, toolCallId, status }) => {
      const parsed = useValidatedArgs(requestOptionListInputSchema, args);
      if (!parsed) {
        return <ToolArgsPlaceholder running={status.type === "running"} />;
      }

      const id = toolCallId ?? "unknown";
      const selectionMode = parsed.selectionMode ?? "single";
      const minSelections = parsed.minSelections ?? 1;

      if (result) {
        const raw = result as Record<string, unknown>;
        const cancelled = raw.cancelled === true;
        const selection = raw.selection as OptionListSelection;

        return (
          <OptionList
            id={id}
            options={parsed.options}
            selectionMode={selectionMode}
            minSelections={minSelections}
            maxSelections={parsed.maxSelections}
            choice={cancelled ? null : selection}
          />
        );
      }

      return (
        <OptionList
          id={id}
          options={parsed.options}
          selectionMode={selectionMode}
          minSelections={minSelections}
          maxSelections={parsed.maxSelections}
          defaultValue={parsed.defaultValue ?? undefined}
          onAction={(actionId: string, selection: OptionListSelection) => {
            void httpClient.postCommand("/hitl/respond", {
              id: toolCallId,
              response: {
                selection,
                cancelled: actionId === "cancel",
              },
            });
          }}
        />
      );
    },
  },

  // Question flow tool - renders QuestionFlow (with built-in "Other" + inline textarea)
  requestQuestionFlow: {
    type: "backend",
    render: ({ args, result, toolCallId, status }) => {
      const { t } = useTranslation("common");
      const parsed = useValidatedArgs(requestQuestionFlowInputSchema, args);
      if (!parsed) {
        return <ToolArgsPlaceholder running={status.type === "running"} />;
      }

      const id = toolCallId ?? "unknown";

      if (result) {
        const raw = result as Record<string, unknown>;
        const cancelled = raw.cancelled === true;
        const answers = (raw.answers ?? {}) as Record<string, string[]>;

        if (cancelled) {
          return (
            <QuestionFlow
              id={id}
              choice={{
                title: parsed.prompt,
                summary: [{ label: t("optionList.cancelled"), value: "—" }],
              }}
            />
          );
        }

        const originalOptionIds = new Map<string, Set<string>>(
          parsed.steps.map((step) => [
            step.id,
            new Set(step.options.map((o) => o.id)),
          ]),
        );

        const summary = parsed.steps.map((step) => {
          const selectedIds = answers[step.id] ?? [];
          const knownIds = originalOptionIds.get(step.id) ?? new Set();
          const optionLabels = step.options
            .filter((opt) => selectedIds.includes(opt.id))
            .map((opt) => opt.label);
          const freeText = selectedIds.filter(
            (id) => !knownIds.has(id) && id.length > 0,
          );
          const allLabels = [...optionLabels, ...freeText];
          return {
            label: step.title,
            value: allLabels.length > 0 ? allLabels.join(", ") : "—",
          };
        });

        return (
          <QuestionFlow id={id} choice={{ title: parsed.prompt, summary }} />
        );
      }

      return (
        <div className="flex flex-col gap-3">
          <QuestionFlow
            id={id}
            steps={parsed.steps}
            onComplete={(answers) => {
              void httpClient.postCommand("/hitl/respond", {
                id: toolCallId,
                response: { answers, cancelled: false },
              });
            }}
          />
          <div className="flex justify-start">
            <Button
              variant="ghost"
              size="default"
              onClick={() =>
                void httpClient.postCommand("/hitl/respond", {
                  id: toolCallId,
                  response: { answers: {}, cancelled: true },
                })
              }
              className="gap-1 rounded-full text-muted-foreground"
            >
              {t("optionList.skip")}
            </Button>
          </div>
        </div>
      );
    },
  },
};
