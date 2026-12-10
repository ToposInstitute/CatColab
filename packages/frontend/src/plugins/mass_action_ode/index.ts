import type { MorType } from "catlog-wasm";
import type { ModelAnalysisContribution, Plugin } from "../../plugin";
import { loadMassActionAnalysis, loadMassActionEquationsAnalysis } from "./builder";

const flowType: MorType = {
    tag: "Hom",
    content: { tag: "Basic", content: "Object" },
};

const contributions = [
    {
        type: "analysis",
        name: "petri-net-simulation",
        label: "Mass-action dynamics",
        description: "Simulate the system using the law of mass action",
        analysisType: "model",
        scope: {
            theory: ["petri-net"],
        },
        load: loadMassActionAnalysis({
            loadSimulator: async () =>
                (await import("./bindings/sym_monoidal_category")).massAction,
            ratesHaveGranularity: true,
        }),
        loadHelp: async () => (await import("./help/petri_net_simulation.mdx")).default,
    },
    {
        type: "analysis",
        name: "petri-net-equations",
        label: "Mass-action dynamics equations",
        description: "Display the symbolic mass-action dynamics equations",
        analysisType: "model",
        scope: {
            theory: ["petri-net"],
        },
        load: loadMassActionEquationsAnalysis({
            loadEquations: async () =>
                (await import("./bindings/sym_monoidal_category")).massActionEquations,
            ratesHaveGranularity: true,
        }),
        loadHelp: async () => (await import("./help/equations.mdx")).default,
    },
    {
        type: "analysis",
        name: "primitive-stock-flow-simulation",
        label: "Mass-action dynamics",
        description: "Simulate the system using the law of mass action",
        analysisType: "model",
        scope: {
            theory: ["primitive-stock-flow"],
        },
        load: loadMassActionAnalysis({
            loadSimulator: async () => (await import("./bindings/category_links")).massAction,
            ratesHaveGranularity: false,
            transitionType: flowType,
        }),
        loadHelp: async () => (await import("./help/stock_flow_simulation.mdx")).default,
    },
    {
        type: "analysis",
        name: "primitive-stock-flow-equations",
        label: "Mass-action dynamics equations",
        description: "Display the symbolic mass-action dynamics equations",
        analysisType: "model",
        scope: {
            theory: ["primitive-stock-flow"],
        },
        load: loadMassActionEquationsAnalysis({
            loadEquations: async () =>
                (await import("./bindings/category_links")).massActionEquations,
            ratesHaveGranularity: false,
        }),
        loadHelp: async () => (await import("./help/equations.mdx")).default,
    },
    {
        type: "analysis",
        name: "primitive-signed-stock-flow-simulation",
        label: "Mass-action dynamics",
        description: "Simulate the system using the law of mass action",
        analysisType: "model",
        scope: {
            theory: ["primitive-signed-stock-flow"],
        },
        load: loadMassActionAnalysis({
            loadSimulator: async () =>
                (await import("./bindings/category_signed_links")).massAction,
            ratesHaveGranularity: false,
            transitionType: flowType,
        }),
        loadHelp: async () => (await import("./help/simulation.mdx")).default,
    },
    {
        type: "analysis",
        name: "primitive-signed-stock-flow-equations",
        label: "Mass-action dynamics equations",
        description: "Display the symbolic mass-action dynamics equations",
        analysisType: "model",
        scope: {
            theory: ["primitive-signed-stock-flow"],
        },
        load: loadMassActionEquationsAnalysis({
            loadEquations: async () =>
                (await import("./bindings/category_signed_links")).massActionEquations,
            ratesHaveGranularity: false,
        }),
        loadHelp: async () => (await import("./help/equations.mdx")).default,
    },
] satisfies ModelAnalysisContribution[];

export default {
    namespace: "std",
    name: "mass-action-ode",
    contributions,
} satisfies Plugin;
