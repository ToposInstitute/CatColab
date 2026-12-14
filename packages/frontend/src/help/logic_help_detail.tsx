import { Title } from "@solidjs/meta";
import { useParams } from "@solidjs/router";
import { type Component, createResource, For, Show, useContext } from "solid-js";
import { Dynamic } from "solid-js/web";
import invariant from "tiny-invariant";

import { PluginRegistryContext, type ResolvedAnalysisManifest } from "../plugin";
import { type Theory, TheoryLibraryContext } from "../theory";

/** Help page for a theory in the standard library. */
export default function LogicHelpPage() {
    const theories = useContext(TheoryLibraryContext);
    invariant(theories, "Library of theories must be provided as context");

    const params = useParams();

    const [theory] = createResource(
        () => params.id,
        (theoryId) => theories.get(theoryId),
    );

    const appTitle = import.meta.env.VITE_APP_TITLE;

    return (
        <Show when={theory()}>
            {(theory) => (
                <>
                    <Title>
                        {theory().name} - {appTitle}
                    </Title>
                    <LogicHelpDetail theory={theory()} />
                </>
            )}
        </Show>
    );
}

function LogicHelpDetail(props: { theory: Theory }) {
    const plugins = useContext(PluginRegistryContext);
    invariant(plugins, "Plugin registry must be provided as context");

    const modelAnalyses = () =>
        plugins.modelAnalyses({ doctrine: props.theory.theory.doctrine, theory: props.theory.id });

    const [content] = createResource(
        () => props.theory.id,
        async (theoryId): Promise<Component<{ theory: Theory }>> => {
            try {
                return (await import(`./logics/${theoryId}.mdx`)).default;
            } catch {
                return (await import("./logics/logic-help-not-found.mdx")).default;
            }
        },
    );

    return (
        <>
            <h1>
                <a href="/help/logics/">Logics</a> / {props.theory.name}
            </h1>
            <h2>Summary</h2>
            <p>
                <i>{props.theory.description}</i>
            </p>
            <Show when={props.theory.modelTypes.length + modelAnalyses().length > 0}>
                <div class="help-summary-lists">
                    <Show when={props.theory.modelTypes.length > 0}>
                        <div>
                            <h3>Definitions</h3>
                            <dl>
                                <For each={props.theory.modelTypes}>
                                    {(typeMeta) => (
                                        <>
                                            <dt>{typeMeta.name}</dt>
                                            <dd>{typeMeta.description}</dd>
                                        </>
                                    )}
                                </For>
                            </dl>
                        </div>
                    </Show>
                    <Show when={modelAnalyses().length > 0}>
                        <div>
                            <h3>Analyses</h3>
                            <dl>
                                <For each={modelAnalyses()}>
                                    {(analysis) => (
                                        <>
                                            <dt>
                                                <a href={`#${analysis.id}`}>{analysis.label}</a>
                                            </dt>
                                            <dd>{analysis.description}</dd>
                                        </>
                                    )}
                                </For>
                            </dl>
                        </div>
                    </Show>
                </div>
            </Show>
            <Show when={content()}>
                {(content) => <Dynamic component={content()} theory={props.theory} />}
            </Show>
            <Show when={modelAnalyses().length > 0}>
                <h2>Analyses</h2>
                <For each={modelAnalyses()}>
                    {(analysis) => <AnalysisHelp analysis={analysis} />}
                </For>
            </Show>
        </>
    );
}

/** Documentation for an analysis, contributed by its plugin. */
function AnalysisHelp(props: { analysis: ResolvedAnalysisManifest }) {
    const plugins = useContext(PluginRegistryContext);
    invariant(plugins, "Plugin registry must be provided as context");

    const [helpComponent] = createResource(
        () => props.analysis.id,
        (id) => plugins.analysisHelp(id),
    );

    return (
        <div id={props.analysis.id} class="help-analysis-pane">
            <h3>{props.analysis.label}</h3>
            <p class="help-analysis-pane-description">{props.analysis.description}</p>
            <Dynamic component={helpComponent()} />
        </div>
    );
}
