import { CausalLoop } from "catcolab-logics/causal-loop";
import { CausalLoopDelays } from "catcolab-logics/causal-loop-delays";
import { Empty } from "catcolab-logics/empty";
import { IndeterminateCausalLoop } from "catcolab-logics/indeterminate-causal-loop";
import { PetriNet } from "catcolab-logics/petri-net";
import { PolynomialODE } from "catcolab-logics/polynomial-ode";
import { PowerSystem } from "catcolab-logics/power-system";
import { PrimitiveSignedStockFlow } from "catcolab-logics/primitive-signed-stock-flow";
import { PrimitiveStockFlow } from "catcolab-logics/primitive-stock-flow";
import { RegNet } from "catcolab-logics/reg-net";
import { SignedPolynomialODE } from "catcolab-logics/signed-polynomial-ode";
import { SimpleOlog } from "catcolab-logics/simple-olog";
import { SimpleSchema } from "catcolab-logics/simple-schema";
import { UnaryDEC } from "catcolab-logics/unary-dec";

/**
 * Which theories the frontend can load through a document binder, and the
 * shapes it uses to load them.
 */
import type { ModelDocument, Notebook, Shape } from "catcolab-documents";
import type { ApiDocumentHandle, ApiDocumentVersion } from "../api";

const theoryShapes = [
    Empty,
    SimpleOlog,
    SimpleSchema,
    PetriNet,
    PolynomialODE,
    SignedPolynomialODE,
    CausalLoop,
    CausalLoopDelays,
    IndeterminateCausalLoop,
    PrimitiveStockFlow,
    PrimitiveSignedStockFlow,
    RegNet,
    UnaryDEC,
    PowerSystem,
] as const;

type TheoryShape = (typeof theoryShapes)[number];

/** A model notebook loaded through a frontend document binder. */
export type ApiNotebook = Notebook<
    TheoryShape,
    ModelDocument,
    ApiDocumentHandle,
    ApiDocumentVersion
>;

/** Shapes whose models can have data instances. */
export const instanceShapes = [SimpleOlog, SimpleSchema] as const;

/** Look up the shape for a theory among all supported theory shapes. */
export function shapeForTheory(theory?: string): TheoryShape | undefined {
    return findShapeForTheory(theoryShapes, theory);
}

/** Look up the shape for a theory among the given shapes, if any. */
export function findShapeForTheory<ShapeType extends Shape & { theory: string }>(
    shapes: ReadonlyArray<ShapeType>,
    theory?: string,
): ShapeType | undefined {
    return shapes.find((shape) => shape.theory === theory);
}
