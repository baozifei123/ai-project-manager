use std::fs;
use std::path::PathBuf;

fn main() {
    // Bootstrap clean checkouts / post-`cargo clean` builds: tauri_build verifies that
    // bundled resource `target/release/aipm.exe` exists before cargo compiles `--bin aipm`.
    // Touching a placeholder when absent breaks the chicken-and-egg cycle; `pnpm build:installer`
    // always builds `--release --bin aipm` to overwrite it with the real binary.
    if let Ok(manifest_dir) = std::env::var("CARGO_MANIFEST_DIR") {
        let release_dir = PathBuf::from(manifest_dir).join("target").join("release");
        let _ = fs::create_dir_all(&release_dir);
        let res_path = release_dir.join("aipm.exe");
        if !res_path.exists() {
            let _ = fs::File::create(&res_path);
        }
    }
    println!("cargo:rerun-if-env-changed=AI_PM_AS_INVOKER");
    println!("cargo:rerun-if-env-changed=AI_PM_REQUIRE_ADMIN");
    #[cfg(windows)]
    {
        let is_release = std::env::var("PROFILE").as_deref() == Ok("release");
        let level = if std::env::var("AI_PM_AS_INVOKER").as_deref() == Ok("1")
            || (!is_release && std::env::var("AI_PM_REQUIRE_ADMIN").as_deref() != Ok("1"))
        {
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

        // Ensure Windows test harnesses (integration tests & lib unit tests) also embed
        // Common-Controls v6 with `asInvoker` so binaries linking Tauri/rfd/comctl32 don't
        // fail at startup with 0xc0000139 (STATUS_ENTRYPOINT_NOT_FOUND).
        if let Ok(out_dir) = std::env::var("OUT_DIR") {
            let test_manifest_path = PathBuf::from(&out_dir).join("test-comctl6.manifest");
            let test_manifest = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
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
        <requestedExecutionLevel level="asInvoker" uiAccess="false" />
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>
"#;
            if fs::write(&test_manifest_path, test_manifest).is_ok() {
                println!("cargo:rustc-link-arg-tests=/MANIFEST:EMBED");
                println!(
                    "cargo:rustc-link-arg-tests=/MANIFESTINPUT:{}",
                    test_manifest_path.display()
                );
            }
        }
    }
    #[cfg(not(windows))]
    {
        tauri_build::build();
    }
}
