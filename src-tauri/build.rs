use std::fs;
use std::path::PathBuf;

fn main() {
    // Bootstrap clean checkouts / post-`cargo clean` builds: tauri_build verifies that
    // bundled resource `target/release/ai-pm-mcp.exe` exists before cargo compiles `--bin ai-pm-mcp`.
    // Touching a placeholder when absent breaks the chicken-and-egg cycle; `pnpm build:installer`
    // always builds `--release --bin ai-pm-mcp` first to overwrite it with the real binary.
    if let Ok(manifest_dir) = std::env::var("CARGO_MANIFEST_DIR") {
        let mcp_res = PathBuf::from(manifest_dir)
            .join("target")
            .join("release")
            .join("ai-pm-mcp.exe");
        if !mcp_res.exists() {
            if let Some(parent) = mcp_res.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::File::create(&mcp_res);
        }
    }
    tauri_build::build()
}
