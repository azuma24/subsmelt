fn main() {
    pyo3_build_config::add_extension_module_link_args();
    // Xcode 27 can otherwise leave the string table misaligned in a
    // dynamic_lookup extension, making dyld reject the finished module.
    if cfg!(target_os = "macos") {
        println!("cargo:rustc-cdylib-link-arg=-Wl,-fixup_chains");
    }
}
