import type { ModelAnalysisContribution, Plugin } from "../../plugin";

const contributions = [
    {
        type: "analysis",
        name: "composition-pattern",
        label: "Composition pattern",
        description:
            "Visualize the composition pattern of the model as an undirected wiring diagram",
        analysisType: "model",
        scope: {}, // Applicable to any model.
        load: async () => (await import("./uwd_visualization")).default,
        loadHelp: async () => (await import("./help.mdx")).default,
    } satisfies ModelAnalysisContribution,
];

export default {
    namespace: "std",
    name: "uwd-visualization",
    contributions,
} satisfies Plugin;
