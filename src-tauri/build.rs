use std::fs;
use std::path::PathBuf;

fn main() {
    // Bootstrap clean checkouts / post-`cargo clean` builds: tauri_build verifies that
    // bundled resource `target/release/aipm.exe` exists before cargo compiles `--bin aipm`.
    // Touching a placeholder when absent breaks the chicken-and-egg cycle; `pnpm build:installer`
    // always builds `--release --bin aipm` to overwrite it with the real binary.
    if std::env::var("PROFILE").as_deref() == Ok("debug") {
        // tauri-build copies bundled resources into target/debug. A release placeholder
        // must never replace Cargo's debug CLI (including during a shared-target test).
        let mut config: serde_json::Value = std::env::var("TAURI_CONFIG")
            .map(|raw| serde_json::from_str(&raw).expect("invalid TAURI_CONFIG"))
            .unwrap_or_else(|_| serde_json::json!({}));
        config["bundle"]["resources"]["target/release/aipm.exe"] = serde_json::Value::Null;
        std::env::set_var("TAURI_CONFIG", config.to_string());
    } else if let Ok(manifest_dir) = std::env::var("CARGO_MANIFEST_DIR") {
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
        let main_requires_admin = std::env::var("AI_PM_AS_INVOKER").as_deref() != Ok("1")
            && (is_release || std::env::var("AI_PM_REQUIRE_ADMIN").as_deref() == Ok("1"));
        let render_manifest = |level: &str| {
            format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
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
            )
        };
        let is_msvc = std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");

        if is_msvc {
            // Embed icon & version resources via tauri-build without a global RT_MANIFEST,
            // then attach per-binary manifests via MSVC linker flags so `ai-project-manager`
            // (requireAdministrator in release) and `aipm` / tests (always asInvoker) can be
            // built in a single Cargo pass without invalidating `ai_project_manager_lib`.
            let windows = tauri_build::WindowsAttributes::new_without_app_manifest();
            tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
                .expect("failed to run tauri-build");

            let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR not set"));
            let invoker_manifest = render_manifest("asInvoker");
            let admin_manifest = render_manifest("requireAdministrator");
            let invoker_path = out_dir.join("invoker-comctl6.manifest");
            let admin_path = out_dir.join("admin-comctl6.manifest");

            let write_if_changed = |path: &PathBuf, content: &str| {
                if fs::read_to_string(path).ok().as_deref() != Some(content) {
                    fs::write(path, content).expect("failed to write Windows manifest");
                }
            };
            write_if_changed(&invoker_path, &invoker_manifest);
            write_if_changed(&admin_path, &admin_manifest);

            let main_manifest_path = if main_requires_admin {
                &admin_path
            } else {
                &invoker_path
            };

            println!("cargo:rustc-link-arg-bin=ai-project-manager=/MANIFEST:EMBED");
            println!("cargo:rustc-link-arg-bin=ai-project-manager=/MANIFESTUAC:NO");
            println!(
                "cargo:rustc-link-arg-bin=ai-project-manager=/MANIFESTINPUT:{}",
                main_manifest_path.display()
            );

            println!("cargo:rustc-link-arg-bin=aipm=/MANIFEST:EMBED");
            println!("cargo:rustc-link-arg-bin=aipm=/MANIFESTUAC:NO");
            println!(
                "cargo:rustc-link-arg-bin=aipm=/MANIFESTINPUT:{}",
                invoker_path.display()
            );

            // Ensure Windows test harnesses (integration tests & lib unit tests) also embed
            // Common-Controls v6 with `asInvoker` so binaries linking Tauri/rfd/comctl32 don't
            // fail at startup with 0xc0000139 (STATUS_ENTRYPOINT_NOT_FOUND).
            println!("cargo:rustc-link-arg-tests=/MANIFEST:EMBED");
            println!("cargo:rustc-link-arg-tests=/MANIFESTUAC:NO");
            println!(
                "cargo:rustc-link-arg-tests=/MANIFESTINPUT:{}",
                invoker_path.display()
            );
        } else {
            let level = if main_requires_admin {
                "requireAdministrator"
            } else {
                "asInvoker"
            };
            let windows =
                tauri_build::WindowsAttributes::new().app_manifest(render_manifest(level));
            tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
                .expect("failed to run tauri-build");
        }
    }
    #[cfg(not(windows))]
    {
        tauri_build::build();
    }
}
