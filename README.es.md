# GlassApp

Cliente de escritorio para WhatsApp, minimalista, con estética **Apple Liquid Glass**.

Hecho con **Tauri 2 + React 19 + TypeScript + Tailwind CSS v4** en la interfaz y **Rust** en el
backend, usando [`whatsapp-rust`](https://github.com/oxidezap/whatsapp-rust) para el protocolo y
SQLite para guardar los datos en tu equipo.

> GlassApp es un proyecto independiente y de código abierto. No está afiliado, respaldado ni
> patrocinado por WhatsApp LLC ni por Meta Platforms, Inc. Usar un cliente no oficial puede ir en
> contra de los términos de servicio de WhatsApp; úsalo bajo tu propia responsabilidad.

[English](README.md) · [Privacidad](PRIVACY.md) · [Instalación](docs/installation.md) · [Pruebas de lanzamiento](docs/release.md)

**Versión preliminar para Windows x64.** La interfaz usa datos ficticios en el navegador. Las llamadas, las videollamadas y la sincronización requieren pruebas con dispositivos reales.

![Conversación de demostración con datos ficticios](docs/chat.jpg)

## Funciones

**Mensajería**
- Inicio de sesión con código QR y sesión persistente; cierre de sesión con opción de eliminar el historial local.
- Chats, grupos, canales y comunidades (con su grupo de avisos y subgrupos).
- Texto con formato de WhatsApp (`*negrita*`, `_cursiva_`, `~tachado~`, `` `código` ``, menciones).
- Responder, reenviar, editar, eliminar para mí o para todos, fijar y destacar mensajes.
- Reacciones con selector rápido y emojis ampliados.
- Vista previa de enlaces, encuestas, ubicaciones, contactos y mensajes de sistema.
- Borradores por chat: lo que escribes en un chat no se pasa a otro.
- Búsqueda global con `Ctrl+K` y búsqueda dentro de cada chat.

**Multimedia**
- Fotos, videos, GIF, documentos, stickers (también con audio) y álbumes 2/3/4/+N.
- Reproductores propios de audio (1× / 1.5× / 2×), video e imagen con zoom, giro y descarga.
- Notas de voz desde el micrófono y adjuntos múltiples mediante el selector, `Ctrl+V` o arrastre al chat o a su fila en la barra lateral.
- Revisa el destinatario y la lista antes de enviar. Puedes añadir o quitar archivos. El límite es de 25 MiB por archivo. El comentario acompaña al primero válido. Si algún envío falla, puedes reintentar solo los pendientes.
- Estados con visor espacial, respuesta y silenciado por contacto.

**Llamadas**
- Llamadas de voz entrantes y salientes con audio real: micrófono y altavoz seleccionables en Ajustes.
- Estado real de la llamada (llamando, conectando, en llamada) y silenciar micrófono o altavoz.
- Historial de llamadas con perdidas, rechazadas, canceladas y duración.

**Experiencia**
- Lectura y "escribiendo…" sincronizados en tiempo real.
- Inicio con Windows y cierre a la bandeja opcionales. Consulta el tamaño del historial en Ajustes.
- Notificaciones opcionales y un modo de privacidad que oculta la ventana al perder el foco.
- Historial cifrado en tu equipo, contraseña opcional y bloqueo con `Ctrl+L`.
- Aviso cuando hay una versión nueva en GitHub.
- Nombres de contacto con prioridad estricta: agenda > empresa > `@usuario` > teléfono. Nunca se
  muestra el nombre que un desconocido eligió para sí mismo como título de chat.
- Cinco fondos atmosféricos y dos modos de vidrio, con gradientes estáticos de bajo consumo.

## Desarrollo

Usa Node 24, Rust estable con MSVC, WebView2 y Visual Studio 2022 con C++ y CMake, y Strawberry Perl. En una terminal de herramientas x64 para Visual Studio ejecuta lo siguiente.

```powershell
npm ci
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- dev
```

Para generar el instalador ejecuta `npm run tauri -- build --bundles nsis -- --locked`. Consulta la [guía de instalación](docs/installation.md).

### Datos locales

| Archivo | Contenido |
| --- | --- |
| `%LOCALAPPDATA%\GlassApp\wa_session.db` | Sesión de WhatsApp (claves del dispositivo vinculado) |
| `%LOCALAPPDATA%\GlassApp\glassapp_data.db` | Chats, mensajes, estados, llamadas, contactos y stickers |

Los dos archivos están cifrados, y puedes añadir una contraseña en Ajustes, Privacidad. Al cerrar sesión puedes conservarlo para la misma cuenta o borrarlo. Vincular otra cuenta reemplaza el historial anterior. Los archivos de Descargas permanecen en el equipo. Consulta [Privacidad](PRIVACY.md).

## Arquitectura

```
src/                     Interfaz (React + TypeScript)
  App.tsx                Estado global y eventos en tiempo real
  api.ts / types.ts      Llamadas tipadas al backend (IPC de Tauri)
  components/            Vistas: chats, llamadas, estados, canales, comunidades, ajustes…
src-tauri/src/           Backend (Rust)
  wa.rs                  Ciclo de vida de WhatsApp, eventos, multimedia y llamadas
  call_audio.rs          Puente de audio nativo para llamadas (micrófono y altavoz)
  db.rs                  Persistencia SQLite, migraciones, búsqueda y resolución de nombres
  lib.rs                 Comandos expuestos a la interfaz
```

## Créditos

- [`whatsapp-rust`](https://github.com/oxidezap/whatsapp-rust) (MIT): protocolo de WhatsApp y VoIP.
- [`cpal`](https://github.com/RustAudio/cpal) (Apache-2.0): acceso a micrófono y altavoz.
- Algunos elementos de animación adaptados de `lucian-uxui` (MIT); cada uno conserva su
  cabecera de licencia.

## Licencia

[MIT](LICENSE)
