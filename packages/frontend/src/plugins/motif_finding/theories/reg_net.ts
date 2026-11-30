import type { ModelAnalysisContribution } from "../../../plugin";
import { loadMotifFindingAnalysis } from "../builder";

export const contributions = [
    {
        type: "analysis",
        name: "reg-net-positive-loops",
        label: "Positive feedback",
        description: "Analyze the network for positive feedback loops",
        analysisType: "model",
        scope: {
            theory: ["reg-net"],
        },
        load: loadMotifFindingAnalysis(
            async () => (await import("../bindings/signed_category")).positiveLoops,
        ),
        loadHelp: async () => (await import("../help/reg_net_positive_loops.mdx")).default,
    },
    {
        type: "analysis",
        name: "reg-net-negative-loops",
        label: "Negative feedback",
        description: "Analyze the network for negative feedback loops",
        analysisType: "model",
        scope: {
            theory: ["reg-net"],
        },
        load: loadMotifFindingAnalysis(
            async () => (await import("../bindings/signed_category")).negativeLoops,
        ),
        loadHelp: async () => (await import("../help/reg_net_negative_loops.mdx")).default,
    },
] satisfies ModelAnalysisContribution[];
