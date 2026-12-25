# Local data and privacy / Privacidad

GlassApp stores one account's local history under `%LOCALAPPDATA%\GlassApp`. Treat the folder, its SQLite journals and backups as sensitive.

| Location | Contents |
| --- | --- |
| `wa_session.db` | Linked-device credentials, keys and session state |
| `glassapp_data.db` | Chats, contacts, messages, media, call records, selected audio devices and downloaded paths |
| WebView local storage | Preferences, account identifier, profile photo, recent emoji and download markers |
| Folders the user chooses | Files explicitly saved by the user |

The databases have no additional application-level encryption. Access to a Windows profile may expose its contents. Use a private Windows account and device encryption. Privacy mode covers the window on focus loss and hides notification details. It does not lock or encrypt the application.

The client connects to WhatsApp services for linking, synchronization, calls and media. Opening external links contacts the selected site. Link previews are read from the page itself, which shows its owner this computer's address: well-known sites load when the message comes into view, and any other site only after a click. Local network addresses are never contacted. Checking for updates contacts GitHub, and only when you press the button in Settings. Microphone access is used for voice notes and calls, and the camera only while it is on in a video call. Desktop notifications can show sender names and message content when privacy mode is off.

Closing to the Windows tray and starting at sign-in are optional. Use the tray menu to quit completely. Automatic startup applies to the current Windows user and persists after WhatsApp sign-out. Disable it in Settings before switching accounts if desired.

## Sign out

In **Ajustes → Cerrar sesión**, choose whether to erase history before confirming. GlassApp restarts to stop the previous session and finish cleanup. If remote deregistration is unconfirmed, review linked devices on your phone. Keeping history allows the same account to reuse it. Linking a different account clears the previous workspace. Downloaded files, Windows notifications, external backups and system caches can survive sign-out. Logical deletion is not a guarantee of forensic erasure.

## Resumen en español

Las bases locales contienen claves, conversaciones y archivos sin cifrado adicional de GlassApp. Las vistas previas de enlaces se leen de la propia página: los sitios conocidos se cargan solos y los demás solo con un clic, porque la página ve la dirección de este equipo. Buscar actualizaciones consulta GitHub, y solo cuando pulsas el botón. El modo de privacidad oculta la ventana al perder el foco y limita el contenido de los avisos. En Ajustes puedes cerrar sesión conservando el historial o borrándolo. Otra cuenta reemplaza el historial anterior. Las descargas y copias externas se conservan. Si WhatsApp no confirma la desvinculación, revisa los dispositivos vinculados en el teléfono.
