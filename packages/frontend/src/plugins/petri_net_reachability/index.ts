import type { ModelAnalysisContribution, Plugin } from "../../plugin";

const contributions = [
    {
        type: "analysis",
        name: "subreachability",
        label: "Sub-reachability check",
        description: "Check that forbidden tokenings are unreachable",
        analysisType: "model",
        scope: {
            theory: ["petri-net"],
        },
        load: async () => (await import("./subreachability")).default,
        loadHelp: async () => (await import("./help.mdx")).default,
    } satisfies ModelAnalysisContribution,
];

export default {
    namespace: "std",
    name: "petri-net-reachability",
    contributions,
} satisfies Plugin;
