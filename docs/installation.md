# Windows x64 installation

Use a disposable Windows profile for the first test. Keep the main account unlinked until completing the [release checklist](release.md).

## Installer

Download the setup executable and `SHA256SUMS.txt` from the same reviewed release. In PowerShell, run `Get-FileHash .\GlassApp_0.5.3_x64-setup.exe -Algorithm SHA256` and compare the full result with the published checksum. A matching digest checks file integrity. Preview builds may be unsigned. Confirm the source before running any installer.

Open GlassApp and link from **WhatsApp → Linked devices → Link a device**. Never share the QR code. Use **Ajustes** for privacy, audio devices and sign-out. If the app reports an unowned legacy history, close GlassApp and preserve the entire data directory separately before starting with an empty workspace. Never attach that directory to a bug report.

The first start of 0.5.0 encrypts an existing history and needs free disk space for a full copy of it. Earlier versions cannot open the encrypted files, so going back requires a backup of the data directory made before upgrading.

## From source

Install Git, Node 24, stable Rust with the Windows MSVC toolchain, WebView2 and Visual Studio 2022 Build Tools with Desktop development with C++, Windows SDK and CMake. Install a native Windows Perl such as Strawberry Perl, which OpenSSL needs to compile; the Perl included with Git does not work. Open the x64 Native Tools prompt at the repository root. Check `where cmake`, `where cl` and `where perl` before building.

```bat
npm ci
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- dev
```

Close the development instance before packaging.

```bat
npm run tauri -- build --bundles nsis -- --locked
```

Look in `src-tauri\target\release\bundle\nsis` or the corresponding `CARGO_TARGET_DIR`. The first build downloads the pinned Git dependency, Rust crates and NSIS tooling. Reserve sufficient disk space for both debug and release artifacts. A browser-only demo is available with `npm run dev`.
