import type { ModelAnalysisContribution } from "../../../plugin";
import { loadMotifFindingAnalysis } from "../builder";

export const contributions = [
    {
        type: "analysis",
        name: "causal-loop-negative-loops",
        label: "Balancing loops",
        description: "Analyze the diagram for balancing loops",
        analysisType: "model",
        scope: {
            theory: ["causal-loop"],
        },
        load: loadMotifFindingAnalysis(
            async () => (await import("../bindings/signed_category")).negativeLoops,
        ),
        loadHelp: async () => (await import("../help/causal_loop_negative_loops.mdx")).default,
    },
    {
        type: "analysis",
        name: "causal-loop-positive-loops",
        label: "Reinforcing loops",
        description: "Analyze the diagram for reinforcing loops",
        analysisType: "model",
        scope: {
            theory: ["causal-loop"],
        },
        load: loadMotifFindingAnalysis(
            async () => (await import("../bindings/signed_category")).positiveLoops,
        ),
        loadHelp: async () => (await import("../help/causal_loop_positive_loops.mdx")).default,
    },
] satisfies ModelAnalysisContribution[];
