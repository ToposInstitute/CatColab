import type { ModelAnalysisContribution, Plugin } from "../../plugin";

const contributions = [
    {
        type: "analysis",
        name: "causal-loop-simulation",
        label: "Linear ODE dynamics",
        description: "Simulate the system using a constant-coefficient linear first-order ODE",
        analysisType: "model",
        scope: {
            theory: ["causal-loop"],
        },
        load: async () => (await import("./linear_ode")).default,
        loadHelp: async () => (await import("./help/causal_loop.mdx")).default,
    },
    {
        type: "analysis",
        name: "reg-net-simulation",
        label: "Linear ODE dynamics",
        description: "Simulate the system using a constant-coefficient linear first-order ODE",
        analysisType: "model",
        scope: {
            theory: ["reg-net"],
        },
        load: async () => (await import("./linear_ode")).default,
        loadHelp: async () => (await import("./help/reg_net.mdx")).default,
    },
] satisfies ModelAnalysisContribution[];

export default {
    namespace: "std",
    name: "linear-ode",
    contributions,
} satisfies Plugin;
