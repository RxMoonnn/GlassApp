<div align="center">

<img src="docs/portada.jpg" alt="GlassApp junto a un chat de grupo sobre un fondo de flor violeta" width="100%">

# Tus chats de WhatsApp, en cristal

Un cliente de escritorio no oficial con paneles translúcidos, historial cifrado y bloqueo con contraseña.

![Windows x64](https://img.shields.io/badge/Windows-x64-3447C4?style=flat-square)
![Rust](https://img.shields.io/badge/backend-Rust-1F2C8C?style=flat-square)
![Tauri 2](https://img.shields.io/badge/Tauri-2-7F92FF?style=flat-square)
![React 19](https://img.shields.io/badge/React-19-5D54D9?style=flat-square)
[![MIT](https://img.shields.io/badge/licencia-MIT-87357A?style=flat-square)](LICENSE)
![Versión preliminar](https://img.shields.io/badge/estado-preliminar-A8431F?style=flat-square)

[**Descargar**](https://github.com/RxMoonnn/GlassApp/releases) · [**Probar la demo**](#pruébala-sin-teléfono) · [**English**](README.md) · [**Cambios**](CHANGELOG.md)

</div>

> [!IMPORTANT]
> GlassApp es una versión preliminar y no está afiliada a WhatsApp ni a Meta. Un cliente no oficial puede dejar de funcionar si cambia el protocolo y puede poner en riesgo tu cuenta. Los nombres y chats de estas imágenes son inventados.

## Ponla a tu gusto

Elige un fondo de cristal o usa tu propia foto, decide cuánto se transparentan los paneles y quédate con uno de los cuatro colores, en claro u oscuro. ¿Prefieres algo más discreto? Apaga el cristal y tendrás un diseño plano y sencillo.

<img src="docs/temas.jpg" alt="El mismo chat con el tema claro plano, un fondo de amanecer rosa y uno de laguna azul" width="100%">

## Sigue escribiendo durante una llamada

La llamada ocupa una tarjeta pequeña que puedes mover o sacar a su propia ventana. Contesta desde un aviso emergente, cambia de micrófono, altavoz o cámara sin colgar y activa el video cuando haga falta.

<img src="docs/llamada.jpg" alt="Una tarjeta de llamada flotando sobre un chat abierto" width="100%">

## Tus chats son tuyos

Los chats y la sesión se guardan cifrados en tu equipo con SQLCipher. Añade una contraseña y bloquea todo con <kbd>Ctrl</kbd>+<kbd>L</kbd> o tras un rato sin usarla. Los avisos siguen llegando, sin mostrar lo que dicen.

<img src="docs/bloqueo.jpg" alt="La pantalla de bloqueo pidiendo la contraseña" width="100%">

Una contraseña olvidada no se puede recuperar. Lee [qué se guarda y qué no se cifra](PRIVACY.md).

## Qué puedes hacer

| | |
| --- | --- |
| 💬 **Mensajes** | Respuestas, reacciones, ediciones, reenvíos, destacados, borradores, encuestas y formato |
| 🖼️ **Multimedia** | Fotos, videos, documentos, notas de voz y stickers. Arrastra varios archivos y revísalos antes de enviar |
| 📞 **Llamadas** | De voz y de video, con historial |
| 👥 **Espacios** | Grupos, comunidades, canales y estados |
| 🔎 **Búsqueda** | En todos los chats con <kbd>Ctrl</kbd>+<kbd>K</kbd>, o dentro de uno |
| 🪟 **Windows** | Notificaciones, bandeja e inicio con el equipo si quieres |
| ⬆️ **Versiones** | Un aviso cuando se publica una nueva. Tú decides cuándo instalarla |

Una cuenta a la vez: vincular otra reemplaza el historial guardado. Las llamadas y la sincronización todavía necesitan pruebas en más equipos.

## Empieza

1. Descarga el instalador y `SHA256SUMS.txt` desde [Releases](https://github.com/RxMoonnn/GlassApp/releases). Si aún no hay ninguna versión, [compílala tú](docs/installation.md).
2. Abre GlassApp y escanea el código QR desde **WhatsApp → Dispositivos vinculados → Vincular dispositivo**.
3. Crea tu contraseña en **Ajustes → Privacidad**.

El instalador todavía no está firmado, así que Windows puede mostrar una advertencia. [Comprueba antes el archivo](docs/installation.md#installer).

### Pruébala sin teléfono

La demo funciona en el navegador con datos de ejemplo y no se conecta a ninguna cuenta. Necesitas Node 24.

```sh
npm ci
npm run dev
```

## Por dentro

Rust se encarga del protocolo, los datos y el audio de las llamadas. React dibuja la interfaz dentro de WebView2.

[Arquitectura](docs/architecture.md) · [Compilar](docs/installation.md#from-source) · [Colaborar](CONTRIBUTING.md) · [Avisar de un problema de seguridad](SECURITY.md) · [Pruebas de lanzamiento](docs/release.md)

## Gracias

A [whatsapp-rust](https://github.com/oxidezap/whatsapp-rust) por el protocolo, a [Tauri](https://tauri.app), a [CPAL](https://github.com/RustAudio/cpal) y a [SQLCipher](https://github.com/sqlcipher/sqlcipher). Consulta todos los [avisos de terceros](THIRD_PARTY_NOTICES.md).

[Licencia MIT](LICENSE)
