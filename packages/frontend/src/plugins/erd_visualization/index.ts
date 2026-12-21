import type { ModelAnalysisContribution, Plugin } from "../../plugin";

const contributions = [
    {
        type: "analysis",
        name: "schema",
        label: "Entity-relationship diagram",
        description: "Visualize the schema as an entity-relationship diagram",
        analysisType: "model",
        scope: {
            theory: ["simple-schema"],
        },
        load: async () => (await import("./erd_visualization")).default,
        loadHelp: async () => (await import("./help.mdx")).default,
    } satisfies ModelAnalysisContribution,
];

export default {
    namespace: "std",
    name: "erd-visualization",
    contributions,
} satisfies Plugin;
