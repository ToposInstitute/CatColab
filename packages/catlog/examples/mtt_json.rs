mod mtt {
    #[path = "../src/mtt/ast.rs"]
    pub mod ast;
    #[path = "../src/mtt/display_helpers.rs"]
    pub mod display_helpers;
    #[path = "../src/mtt/parser.rs"]
    pub mod parser;
}

fn main() {
    let source = r#"
impl PeopleAndDogs for Schema {
    const String : AttrType;
    const Person : Entity;
    const Dog : Entity;
    const first_name : Person -> String;
    const last_name : Person -> String;
    const owner : Dog -> Person;

    fn owners_first_name(d : Dog) -> String {
        first_name(owner(d))
    }
}
"#;
    let model = mtt::parser::parse_model(source).expect("parse model");
    println!("{}", serde_json::to_string_pretty(&model).expect("serialize model"));
}
