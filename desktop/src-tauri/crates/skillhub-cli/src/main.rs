fn main() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    std::process::exit(skillhub_core::distribution::standalone_cli(&args));
}
