<div align="center">

<img src="docs/portada.jpg" alt="GlassApp next to a group chat over a violet flower backdrop" width="100%">

# Your WhatsApp chats, behind glass

An unofficial desktop client with translucent panels, encrypted local history and a password lock.

![Windows x64](https://img.shields.io/badge/Windows-x64-3447C4?style=flat-square)
![Rust](https://img.shields.io/badge/backend-Rust-1F2C8C?style=flat-square)
![Tauri 2](https://img.shields.io/badge/Tauri-2-7F92FF?style=flat-square)
![React 19](https://img.shields.io/badge/React-19-5D54D9?style=flat-square)
[![MIT](https://img.shields.io/badge/license-MIT-87357A?style=flat-square)](LICENSE)
![Pre-release](https://img.shields.io/badge/status-pre--release-A8431F?style=flat-square)

[**Download**](https://github.com/RxMoonnn/GlassApp/releases) · [**Try the demo**](#try-it-without-a-phone) · [**Español**](README.es.md) · [**Changes**](CHANGELOG.md)

</div>

> [!IMPORTANT]
> GlassApp is a pre-release and is not affiliated with WhatsApp or Meta. An unofficial client can break when the protocol changes and may put your account at risk. Every name and chat in these images is made up. The interface is in Spanish.

## Make it yours

Pick a glass backdrop or use your own photo, choose how clear the panels are, and set one of four accent colours in light or dark. Prefer something quieter? Turn the glass off and get a flat, plain layout.

<img src="docs/temas.jpg" alt="The same chat in a flat light theme, a pink dawn backdrop and a blue lagoon backdrop" width="100%">

## Keep chatting during a call

Calls live in a small card you can drag around or take out to its own window. Answer from a pop-up, change microphone, speaker or camera mid-call, and start video when you need it.

<img src="docs/llamada.jpg" alt="A call card floating over an open chat" width="100%">

## Your chats stay yours

Chats and session are encrypted on your computer with SQLCipher. Add a password and lock everything with <kbd>Ctrl</kbd>+<kbd>L</kbd> or after a while without use. Notifications keep arriving without showing what they say.

<img src="docs/bloqueo.jpg" alt="The lock screen asking for the password" width="100%">

A forgotten password cannot be recovered. Read [what is stored and what is not encrypted](PRIVACY.md).

## What you can do

| | |
| --- | --- |
| 💬 **Messages** | Replies, reactions, edits, forwards, stars, drafts, polls and formatting |
| 🖼️ **Media** | Photos, video, documents, voice notes and stickers. Drop several files at once and check them before sending |
| 📞 **Calls** | Voice and video, with call history |
| 👥 **Spaces** | Groups, communities, channels and statuses |
| 🔎 **Search** | Across all chats with <kbd>Ctrl</kbd>+<kbd>K</kbd>, or inside one |
| 🪟 **Windows** | Notifications, tray and optional start at sign-in |
| ⬆️ **Updates** | A notice when a new version is published. You decide when to install it |

One account at a time: linking a different one replaces the local history. Calls and synchronization still need testing on more devices.

## Get started

1. Download the installer and `SHA256SUMS.txt` from [Releases](https://github.com/RxMoonnn/GlassApp/releases). If there is no release yet, [build it from source](docs/installation.md).
2. Open GlassApp and scan the QR code from **WhatsApp → Linked devices → Link a device**.
3. Create your password in **Ajustes → Privacidad**.

The installer is not signed yet, so Windows may show a warning. [Check the file first](docs/installation.md#installer).

### Try it without a phone

The demo runs in a browser with sample data and connects to no account. You need Node 24.

```sh
npm ci
npm run dev
```

## Under the hood

Rust handles the protocol, storage and call audio. React draws the interface inside WebView2.

[Architecture](docs/architecture.md) · [Build](docs/installation.md#from-source) · [Contribute](CONTRIBUTING.md) · [Report a security problem](SECURITY.md) · [Release checklist](docs/release.md)

## Thanks

To [whatsapp-rust](https://github.com/oxidezap/whatsapp-rust) for the protocol, [Tauri](https://tauri.app), [CPAL](https://github.com/RustAudio/cpal) and [SQLCipher](https://github.com/sqlcipher/sqlcipher). See all the [third-party notices](THIRD_PARTY_NOTICES.md).

[MIT license](LICENSE)
