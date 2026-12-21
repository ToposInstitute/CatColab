use super::AnalysisType;

use AnalysisType::{Diagram, Model};

type Mapping = (AnalysisType, &'static [&'static str], &'static str, &'static str);

const MAPPINGS: &[Mapping] = &[
    (Model, &[], "composition-pattern", "std/uwd-visualization/composition-pattern"),
    (
        Model,
        &[
            "simple-olog",
            "simple-schema",
            "causal-loop",
            "causal-loop-delays",
            "indeterminate-causal-loop",
            "reg-net",
            "power-system",
        ],
        "diagram",
        "std/graph-visualization/model",
    ),
    (Model, &["unary-dec"], "graph", "std/graph-visualization/model"),
    (Model, &["petri-net"], "diagram", "std/graph-visualization/petri-net"),
    (
        Model,
        &["primitive-stock-flow", "primitive-signed-stock-flow"],
        "diagram",
        "std/graph-visualization/stock-flow",
    ),
    (
        Diagram,
        &["simple-olog", "simple-schema", "unary-dec"],
        "graph",
        "std/graph-visualization/diagram",
    ),
    (Diagram, &["simple-schema"], "tabularview", "std/diagram-tabular-view/view"),
    (Diagram, &["unary-dec"], "decapodes", "std/decapodes/simulation"),
    (Model, &["simple-schema"], "erd", "std/erd-visualization/schema"),
    (Model, &["simple-schema"], "sql", "std/sql-export/schema-export"),
    (Model, &["power-system"], "kuramoto", "std/kuramoto/simulation"),
    (
        Model,
        &["petri-net"],
        "subreachability",
        "std/petri-net-reachability/subreachability",
    ),
    (
        Model,
        &["petri-net"],
        "stochastic-mass-action",
        "std/mass-action-stochastic/simulation",
    ),
    (Model, &["petri-net"], "mass-action", "std/mass-action-ode/petri-net-simulation"),
    (
        Model,
        &["petri-net"],
        "mass-action-equations",
        "std/mass-action-ode/petri-net-equations",
    ),
    (
        Model,
        &["primitive-stock-flow"],
        "mass-action",
        "std/mass-action-ode/primitive-stock-flow-simulation",
    ),
    (
        Model,
        &["primitive-stock-flow"],
        "mass-action-equations",
        "std/mass-action-ode/primitive-stock-flow-equations",
    ),
    (
        Model,
        &["primitive-signed-stock-flow"],
        "mass-action",
        "std/mass-action-ode/primitive-signed-stock-flow-simulation",
    ),
    (
        Model,
        &["primitive-signed-stock-flow"],
        "mass-action-equations",
        "std/mass-action-ode/primitive-signed-stock-flow-equations",
    ),
    (
        Model,
        &["polynomial-ode"],
        "polynomial-ode-simulation",
        "std/polynomial-ode/polynomial-ode-simulation",
    ),
    (
        Model,
        &["polynomial-ode"],
        "polynomial-ode-equations",
        "std/polynomial-ode/polynomial-ode-equations",
    ),
    (
        Model,
        &["signed-polynomial-ode"],
        "polynomial-ode-simulation",
        "std/polynomial-ode/signed-polynomial-ode-simulation",
    ),
    (
        Model,
        &["signed-polynomial-ode"],
        "polynomial-ode-equations",
        "std/polynomial-ode/signed-polynomial-ode-equations",
    ),
    (Model, &["causal-loop"], "linear-ode", "std/linear-ode/causal-loop-simulation"),
    (Model, &["reg-net"], "linear-ode", "std/linear-ode/reg-net-simulation"),
    (
        Model,
        &["causal-loop"],
        "lotka-volterra",
        "std/lotka-volterra/causal-loop-simulation",
    ),
    (Model, &["reg-net"], "lotka-volterra", "std/lotka-volterra/reg-net-simulation"),
    (
        Model,
        &["causal-loop"],
        "negative-loops",
        "std/motif-finding/causal-loop-negative-loops",
    ),
    (
        Model,
        &["causal-loop"],
        "positive-loops",
        "std/motif-finding/causal-loop-positive-loops",
    ),
    (
        Model,
        &["causal-loop-delays"],
        "negative-loops",
        "std/motif-finding/causal-loop-delays-negative-loops",
    ),
    (
        Model,
        &["causal-loop-delays"],
        "positive-loops",
        "std/motif-finding/causal-loop-delays-positive-loops",
    ),
    (
        Model,
        &["causal-loop-delays"],
        "delayed-negative-loops",
        "std/motif-finding/causal-loop-delays-delayed-negative-loops",
    ),
    (
        Model,
        &["causal-loop-delays"],
        "delayed-positive-loops",
        "std/motif-finding/causal-loop-delays-delayed-positive-loops",
    ),
    (
        Model,
        &["indeterminate-causal-loop"],
        "negative-loops",
        "std/motif-finding/indeterminate-causal-loop-negative-loops",
    ),
    (
        Model,
        &["indeterminate-causal-loop"],
        "positive-loops",
        "std/motif-finding/indeterminate-causal-loop-positive-loops",
    ),
    (
        Model,
        &["indeterminate-causal-loop"],
        "indeterminateLoops",
        "std/motif-finding/indeterminate-causal-loop-indeterminate-loops",
    ),
    (
        Model,
        &["reg-net"],
        "negative-loops",
        "std/motif-finding/reg-net-negative-loops",
    ),
    (
        Model,
        &["reg-net"],
        "positive-loops",
        "std/motif-finding/reg-net-positive-loops",
    ),
];

fn applies(scope: &[&str], theory: &str) -> bool {
    scope.is_empty() || scope.contains(&theory)
}

pub(super) fn plugin_analysis_id(
    kind: &AnalysisType,
    theory: &str,
    id: &str,
) -> Option<&'static str> {
    MAPPINGS.iter().find_map(|(entry_kind, scope, legacy, plugin)| {
        (kind == entry_kind && applies(scope, theory) && id == *legacy).then_some(*plugin)
    })
}

pub(super) fn legacy_analysis_id(
    kind: &AnalysisType,
    theory: &str,
    id: &str,
) -> Option<&'static str> {
    MAPPINGS.iter().find_map(|(entry_kind, scope, legacy, plugin)| {
        (kind == entry_kind && applies(scope, theory) && id == *plugin).then_some(*legacy)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mappings_are_unique_in_both_directions() {
        for (i, (kind, scope, legacy, plugin)) in MAPPINGS.iter().enumerate() {
            for (other_kind, other_scope, other_legacy, other_plugin) in &MAPPINGS[i + 1..] {
                let overlap = scope.is_empty()
                    || other_scope.is_empty()
                    || scope.iter().any(|theory| other_scope.contains(theory));
                if kind == other_kind && overlap {
                    assert_ne!(legacy, other_legacy);
                    assert_ne!(plugin, other_plugin);
                }
            }
            for theory in if scope.is_empty() {
                &["any-theory"][..]
            } else {
                scope
            } {
                assert_eq!(plugin_analysis_id(kind, theory, legacy), Some(*plugin));
                assert_eq!(legacy_analysis_id(kind, theory, plugin), Some(*legacy));
            }
        }
    }

    #[test]
    fn resolves_ids_by_kind_and_theory() {
        for (kind, theory, old, new) in [
            (Model, "unary-dec", "graph", "std/graph-visualization/model"),
            (Diagram, "unary-dec", "graph", "std/graph-visualization/diagram"),
            (Model, "petri-net", "diagram", "std/graph-visualization/petri-net"),
            (Model, "simple-schema", "diagram", "std/graph-visualization/model"),
            (Model, "causal-loop", "linear-ode", "std/linear-ode/causal-loop-simulation"),
            (Model, "reg-net", "linear-ode", "std/linear-ode/reg-net-simulation"),
            (
                Model,
                "indeterminate-causal-loop",
                "indeterminateLoops",
                "std/motif-finding/indeterminate-causal-loop-indeterminate-loops",
            ),
            (
                Model,
                "empty",
                "composition-pattern",
                "std/uwd-visualization/composition-pattern",
            ),
        ] {
            assert_eq!(plugin_analysis_id(&kind, theory, old), Some(new));
            assert_eq!(plugin_analysis_id(&kind, theory, new), None);
            assert_eq!(legacy_analysis_id(&kind, theory, new), Some(old));
            assert_eq!(legacy_analysis_id(&kind, theory, old), None);
        }
    }

    #[test]
    fn leaves_unmapped_ids_unchanged() {
        assert_eq!(plugin_analysis_id(&Model, "petri-net", "unknown-analysis"), None);
        assert_eq!(plugin_analysis_id(&Model, "petri-net", "third-party/plugin/analysis"), None);
        assert_eq!(plugin_analysis_id(&Diagram, "petri-net", "mass-action"), None);
        assert_eq!(plugin_analysis_id(&Model, "simple-olog", "mass-action"), None);
    }
}
