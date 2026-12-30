import { create } from "zustand";

export interface FollowUpSuggestion {
  prompt: string;
  title?: string;
  label?: string;
}

interface SuggestionsState {
  byThread: Record<string, readonly FollowUpSuggestion[]>;
  setSuggestions: (
    threadId: string,
    suggestions: readonly FollowUpSuggestion[],
  ) => void;
  clearSuggestions: (threadId: string) => void;
}

export const useSuggestionsStore = create<SuggestionsState>((set) => ({
  byThread: {},
  setSuggestions: (threadId, suggestions) =>
    set((state) => ({
      byThread: { ...state.byThread, [threadId]: suggestions },
    })),
  clearSuggestions: (threadId) =>
    set((state) => {
      if (!(threadId in state.byThread)) return state;
      const byThread = { ...state.byThread };
      delete byThread[threadId];
      return { byThread };
    }),
}));
