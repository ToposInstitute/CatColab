import type { ModelAnalysisContribution, Plugin } from "../../plugin";

const contributions = [
    {
        type: "analysis",
        name: "causal-loop-simulation",
        label: "Lotka-Volterra dynamics",
        description: "Simulate the system using a Lotka-Volterra ODE",
        analysisType: "model",
        scope: {
            theory: ["causal-loop"],
        },
        load: async () => (await import("./lotka_volterra")).default,
        loadHelp: async () => (await import("./help/causal_loop.mdx")).default,
    },
    {
        type: "analysis",
        name: "reg-net-simulation",
        label: "Lotka-Volterra dynamics",
        description: "Simulate the system using a Lotka-Volterra ODE",
        analysisType: "model",
        scope: {
            theory: ["reg-net"],
        },
        load: async () => (await import("./lotka_volterra")).default,
        loadHelp: async () => (await import("./help/reg_net.mdx")).default,
    },
] satisfies ModelAnalysisContribution[];

export default {
    namespace: "std",
    name: "lotka-volterra",
    contributions,
} satisfies Plugin;
