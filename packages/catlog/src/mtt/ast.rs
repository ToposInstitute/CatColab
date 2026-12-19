//! The AST which is produced by the parsing process and consumed by the
//! checker.

use derive_more::Display;
use textwrap::indent;

use nonempty::NonEmpty;

use crate::mtt::display_helpers::{DHBindings, DHList, DHOver, DHProArrowComposite, DHTuple};

/// Complete surface data for a single pro-arrow: a name together with its
/// domain and codomain [Expression]s.
#[derive(Clone, Display)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde-wasm", derive(tsify::Tsify))]
#[cfg_attr(feature = "serde-wasm", tsify(into_wasm_abi, from_wasm_abi))]
#[display("{name}: {dom} -|-> {cod}")]
pub struct ProArrow {
    /// The name of the pro-arrow.
    pub name: String,
    /// The domain expression.
    pub dom: Expression,
    /// The codomain expression.
    pub cod: Expression,
}

#[derive(Display)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde-wasm", derive(tsify::Tsify))]
#[cfg_attr(feature = "serde-wasm", tsify(into_wasm_abi, from_wasm_abi))]
#[display("{}", models.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n"))]
/// A model type theory programme.
pub struct Programme {
    /// Ordered list of models, the ordering is used for dependency resolution.
    pub models: Vec<Model>,
}

#[derive(Clone, Display)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde-wasm", derive(tsify::Tsify))]
#[cfg_attr(feature = "serde-wasm", tsify(into_wasm_abi, from_wasm_abi))]
#[display("impl {name} for {theory} {{\n{}\n}}", indent(&decls.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n"), "  "))]
/// A model specifies a theory which it instantiates, and provides a finite
/// presentation via generators and relations.
pub struct Model {
    /// Name of the model.
    pub name: String,
    /// Ordered declarations.
    pub decls: Vec<Decl>,
    /// A reference to the static, zero-sized theory implemented in theories/
    /// and instantiated in theories/mod.rs.
    pub theory: String,
}

#[derive(Clone, Display)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde-wasm", derive(tsify::Tsify))]
#[cfg_attr(feature = "serde-wasm", tsify(into_wasm_abi, from_wasm_abi))]
/// A model is finitely presented by generators and relations.
pub enum Decl {
    #[display("const {name} : {over};")]
    /// An object genetaror.
    ObjectGenerator {
        /// The name of the generator.
        name: String,
        /// The object in the theory over which this object lies.
        over: Expression,
    },

    #[display("const {name} : {dom} -> {cod}{};", DHOver(over))]
    /// A pro-arrow generator.
    ProArrowGenerator {
        /// The name of the generator.
        name: String,
        /// The domain [ObjectType](crate::mtt::checker::ObjectType) of the generator.
        dom: Expression,
        /// The codomain [ObjectType](crate::mtt::checker::ObjectType) of the generator.
        cod: Expression,
        /// The pro-arrow P in the theory for which the generator lies over
        /// P(dom, cod). If this is omitted the checker will attempt to infer
        /// it.
        over: ExpressionProArrow,
    },

    #[display("fn {name}({binder}) -> {codomain}{} {{\n{}\n}}", DHOver(over), indent(&body.to_string(), "  "))]
    /// A derived pro-term, something of the form Γ | x : X ⊢_P y : Y, where P
    /// is a theory-proarrow.
    Definition {
        /// The name of the definition, effectively the name "y" in the above.
        name: String,
        /// The domain binding, "x : X" in the above.
        binder: Binder,
        /// The codomain object, "Y" in the above.
        codomain: Expression,
        /// The theory pro-arrow over which this pro-term judgement lives. If
        /// this is omitted the checker will attempt to infer it.
        over: ExpressionProArrow,
        /// The content of the definition, effectively the content of "y" in the
        /// above.
        body: Expression,
    },

    #[display(
        "rel {name}({binder}) -> {codomain}{} {{\n  {lhs} == {rhs}\n}}",
        DHOver(over)
    )]
    /// A generating relation, something of the form Γ | r : Eq(x : X, Y, t, s),
    /// which equates two pro-terms in the presentation.
    Relation {
        /// The name of the definition, effectively the name "r" in the above.
        name: String,
        /// The domain binding, the "x : X" in the above.
        binder: Binder,
        /// The codomain object, the "Y" in the above.
        codomain: Expression,
        /// The common theory pro-arrow over which both pro-term judgments are
        /// made. If this is omitted the checker will attempt to infer it.
        over: ExpressionProArrow,
        /// One of the pro-terms which is the subject of the relation.
        lhs: Expression,
        /// The other of the pro-terms which is the subject of the relation.
        rhs: Expression,
    },

    #[display("use {source} as {local}{}", DHBindings(bindings))]
    /// A use statement, which brings a copy of another model into this model,
    /// possibly with the identification of generating objects.
    Use {
        /// Which model are we importing?
        source: String,
        /// What are we going to call its record?
        local: String,
        /// Which objects are we identifying?
        bindings: Vec<ObjectGeneratorIdentification>,
    },
}

#[derive(Clone, Display)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde-wasm", derive(tsify::Tsify))]
#[cfg_attr(feature = "serde-wasm", tsify(into_wasm_abi, from_wasm_abi))]
/// Purely syntactical expressions for the AST, and as such many of these do not
/// have precise meanings to give. The job of the checker is to elaborate this
/// syntax into rigorous [ObjectType](crate::mtt::checker::ObjectType),
/// [ObjectTerm](crate::mtt::checker::ObjectTerm), and
/// [ProTerm](crate::mtt::checker::ProTerm) instances.
/// This type is very persmissive, far more so than the parser will allow.
pub enum Expression {
    /// A literal string, the atomic case.
    Literal(String),

    #[display("{post} {pre}")]
    /// The juxtaposition of expressions.
    Juxtaposition {
        /// The expression in the "post" position.
        post: Box<Expression>,
        /// The expression in the "pre" position.
        pre: Box<Expression>,
    },

    #[display("{}", DHList(_0))]
    /// A list of expressions.
    List(Vec<Expression>),

    #[display("{}", DHTuple(_0))]
    /// A tuple of expressions, an affordance of convenience for working in
    /// theories with a specified unbiased algebra on lists.
    Tuple(Vec<Expression>),

    #[display("{subject}: {domain} -> {codomain}{}", DHOver(over))]
    /// A pro-arrow annotation, used as a hint during checking.
    ProArrowAnnotation {
        /// The expression being annotated.
        subject: Box<Expression>,
        /// The domain being hinted.
        domain: Box<Expression>,
        /// The codomain being hinted.
        codomain: Box<Expression>,
        /// The optional theory pro-arrow being hinted.
        over: Box<ExpressionProArrow>,
    },
}

#[derive(Clone, Display)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde-wasm", derive(tsify::Tsify))]
#[cfg_attr(feature = "serde-wasm", tsify(into_wasm_abi, from_wasm_abi))]
/// Purely syntactical expressions for the AST, representing the extent to which
/// the user has named a pro-arrow.
pub enum ExpressionProArrow {
    #[display("")]
    /// No pro-arrow provided by the user.
    None,

    #[display("{_0}")]
    /// The user has named a pro-arrow by name alone.
    // TODO: a bare name resolves only to a *generating* pro-arrow, so this
    // form cannot currently name the parametric `Hom`: "over Hom" carries no
    // object for the hom to live over, and we have not decided whether to
    // infer that object from the binder/codomain or to require it explicitly.
    // For now, name a hom via [Self::Complete] with its boundary given
    // explicitly.
    NameOnly(String),

    #[display("{_0}")]
    /// The user has provided complete data for a single pro-arrow.
    Complete(ProArrow),

    #[display("{}", DHProArrowComposite(_0))]
    /// The user has named a non-empty composite of pro-arrows, by name alone.
    // TODO: same Hom problem here.
    CompositeNameOnly(
        #[cfg_attr(feature = "serde-wasm", tsify(type = "[string, ...string[]]"))] NonEmpty<String>,
    ),

    #[display("{}", DHProArrowComposite(_0))]
    /// The user has provided complete data for a non-empty composite of
    /// pro-arrows.
    CompositeComplete(
        #[cfg_attr(feature = "serde-wasm", tsify(type = "[ProArrow, ...ProArrow[]]"))]
        NonEmpty<ProArrow>,
    ),
}

impl Expression {
    /// This function performs a kind of tree rotation, taking the juxtaposition
    /// (F G) H to the right-associated F (G H). Intentionally we do not recurse
    /// through other syntactic forms, as the intended use-case simultaneously
    /// walks the tree and performs checks, calling this as necessary.
    pub fn right_associate_juxtaposition(&self) -> Expression {
        if let Expression::Juxtaposition { post, pre } = self {
            let post = Box::new(post.right_associate_juxtaposition());
            let pre = Box::new(pre.right_associate_juxtaposition());
            if let Expression::Juxtaposition { post: post_post, pre: post_pre } = *post {
                Expression::Juxtaposition {
                    post: post_post,
                    pre: Box::new(Expression::Juxtaposition { post: post_pre, pre }),
                }
            } else {
                Expression::Juxtaposition { post, pre }
            }
        } else {
            self.clone()
        }
    }
}

#[derive(Clone, Display)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde-wasm", derive(tsify::Tsify))]
#[cfg_attr(feature = "serde-wasm", tsify(into_wasm_abi, from_wasm_abi))]
#[display("{object_term} : {object_type}")]
/// A container for binders, used in definitions and relations.
pub struct Binder {
    /// The term being bound.
    pub object_term: Expression,
    /// The object type.
    pub object_type: Expression,
}

#[derive(Clone, Display)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde-wasm", derive(tsify::Tsify))]
#[cfg_attr(feature = "serde-wasm", tsify(into_wasm_abi, from_wasm_abi))]
#[display("{foreign_generator} = {source_generator}")]
/// A specification of identification used when including other models into a
/// new one.
pub struct ObjectGeneratorIdentification {
    /// Name of an object generator from the includee.
    pub foreign_generator: String,
    /// Name of an object generator of the includor.
    pub source_generator: String,
}
