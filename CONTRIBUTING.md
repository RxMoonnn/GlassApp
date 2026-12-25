# Contributing

Start with [Windows setup](docs/installation.md). Use a short-lived topic branch and keep changes focused. Preserve Spanish UI labels, keyboard access, reduced motion support, the existing glass themes and third-party attribution.

Run `npm test`, `npm run build` and `cargo test --locked --manifest-path src-tauri/Cargo.toml`. Add tests for changes to the database, account handling, IPC or call lifecycle. Use synthetic fixtures and attach demo-only screenshots for visual changes. Document migration and rollback implications. See [SECURITY.md](SECURITY.md) for private reports.
