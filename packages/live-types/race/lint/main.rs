#[path = "../../crate/src/lint.rs"]
mod lint;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(lint::stdio(&args));
}
