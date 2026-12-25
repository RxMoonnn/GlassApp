# GlassApp

[Español](README.es.md) · [Installation](docs/installation.md) · [Privacy](PRIVACY.md) · [Contributing](CONTRIBUTING.md)

An unofficial WhatsApp desktop client for Windows x64. GlassApp pairs a Spanish-language Liquid Glass interface with a Rust backend and local SQLite history.

![GlassApp showing a conversation with sample data](docs/chat.jpg)

**Pre-release** · The screenshot uses synthetic data. Live synchronization, calls and upgrades still need verification on real devices. GlassApp is independent of WhatsApp and Meta. The protocol can change and using an unofficial client may put your account at risk.

## What works in the codebase

| Area | Scope |
| --- | --- |
| Messaging | QR linking, chat history, drafts, replies, reactions, edits, stars and search |
| Media | Multi-file drag and drop, paste, attachment review, selective retry and collision-safe downloads |
| Windows | Optional startup at sign-in, close to tray and local database size |
| Navigation | Groups, communities, channels, statuses and call history |
| Voice | Native audio, selectable devices and mute controls. Video calls need testing with real devices |
| Privacy | Encrypted local history, optional password lock, optional notification redaction and window hiding on focus loss |
| Storage | One local account at a time. Linking a different account replaces the previous local history |

## Get started

Use the Windows installer from a reviewed release when available. Until then, follow the [build instructions](docs/installation.md). To explore the interface with sample data and no linked phone, run these commands with Node 24.

```sh
npm ci
npm run dev
```

The desktop build uses the real WhatsApp backend. Read [what is stored locally](PRIVACY.md) before linking a device.

## Project

[Architecture](docs/architecture.md) · [Release checklist](docs/release.md) · [Change log](CHANGELOG.md) · [Security reporting](SECURITY.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

The next milestone is a Windows beta verified on two test accounts and a clean Windows installation. Signed distribution and additional platforms are future work.

[MIT license](LICENSE) · Built with Tauri, React, TypeScript, Tailwind CSS, [whatsapp-rust](https://github.com/oxidezap/whatsapp-rust) and CPAL.
