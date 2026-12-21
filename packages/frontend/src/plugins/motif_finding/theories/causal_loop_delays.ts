import type { ModelAnalysisContribution } from "../../../plugin";
import { loadMotifFindingAnalysis } from "../builder";

export const contributions = [
    {
        type: "analysis",
        name: "causal-loop-delays-negative-loops",
        label: "Balancing loops",
        description: "Find the fast-acting balancing loops",
        analysisType: "model",
        scope: {
            theory: ["causal-loop-delays"],
        },
        load: loadMotifFindingAnalysis(
            async () => (await import("../bindings/delayable_signed_category")).negativeLoops,
        ),
        loadHelp: async () =>
            (await import("../help/causal_loop_delays_negative_loops.mdx")).default,
    },
    {
        type: "analysis",
        name: "causal-loop-delays-positive-loops",
        label: "Reinforcing loops",
        description: "Find the fast-acting reinforcing loops",
        analysisType: "model",
        scope: {
            theory: ["causal-loop-delays"],
        },
        load: loadMotifFindingAnalysis(
            async () => (await import("../bindings/delayable_signed_category")).positiveLoops,
        ),
        loadHelp: async () =>
            (await import("../help/causal_loop_delays_positive_loops.mdx")).default,
    },
    {
        type: "analysis",
        name: "causal-loop-delays-delayed-negative-loops",
        label: "Delayed balancing loops",
        description: "Find the slow-acting balancing loops",
        analysisType: "model",
        scope: {
            theory: ["causal-loop-delays"],
        },
        load: loadMotifFindingAnalysis(
            async () =>
                (await import("../bindings/delayable_signed_category")).delayedNegativeLoops,
        ),
        loadHelp: async () =>
            (await import("../help/causal_loop_delays_delayed_negative_loops.mdx")).default,
    },
    {
        type: "analysis",
        name: "causal-loop-delays-delayed-positive-loops",
        label: "Delayed reinforcing loops",
        description: "Find the slow-acting reinforcing loops",
        analysisType: "model",
        scope: {
            theory: ["causal-loop-delays"],
        },
        load: loadMotifFindingAnalysis(
            async () =>
                (await import("../bindings/delayable_signed_category")).delayedPositiveLoops,
        ),
        loadHelp: async () =>
            (await import("../help/causal_loop_delays_delayed_positive_loops.mdx")).default,
    },
] satisfies ModelAnalysisContribution[];
