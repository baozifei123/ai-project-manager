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
    println!("cargo:rerun-if-env-changed=AI_PM_AS_INVOKER");
    #[cfg(windows)]
    {
        let level = if std::env::var("AI_PM_AS_INVOKER").as_deref() == Ok("1") {
            "asInvoker"
        } else {
            "requireAdministrator"
        };
        let manifest = format!(
            r#"
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity
        type="win32"
        name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0"
        processorArchitecture="*"
        publicKeyToken="6595b64144ccf1df"
        language="*"
      />
    </dependentAssembly>
  </dependency>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="{level}" uiAccess="false" />
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>
"#
        );
        let windows = tauri_build::WindowsAttributes::new().app_manifest(manifest);
        tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
            .expect("failed to run tauri-build");
    }
    #[cfg(not(windows))]
    {
        tauri_build::build();
    }
}
