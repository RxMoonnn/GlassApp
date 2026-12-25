# Local data and privacy / Privacidad

GlassApp stores one account's local history under `%LOCALAPPDATA%\GlassApp`. Treat the folder, its SQLite journals and backups as sensitive.

| Location | Contents |
| --- | --- |
| `wa_session.db` | Linked-device credentials, keys and session state, encrypted |
| `glassapp_data.db` | Chats, contacts, messages, media, call records, selected audio devices and downloaded paths, encrypted |
| `vault.json` | The database key, protected by Windows for the current user and by the password if there is one |
| WebView local storage | Preferences, account identifier, profile photo, recent emoji and download markers |
| `%TEMP%\GlassApp\avisos` | The contact photo of a Windows notification, not encrypted. Removed after two minutes, or at the next start if GlassApp closes first |
| Folders the user chooses | Files explicitly saved by the user |

Both databases are encrypted with SQLCipher and one random key. Without a password, that key is only protected by Windows: another Windows user or another computer cannot use it, but any program running as the same user can. With a password, the key is also encrypted with one derived from it (Argon2id and AES-256-GCM), so the files cannot be opened without it. There is no recovery: a forgotten password means erasing the local data and linking again. Losing `vault.json`, or the Windows profile it belongs to, has the same effect.

If GlassApp cannot encrypt an older history, for example because the disk is full, it keeps using the readable file, says so in **Ajustes → Privacidad** and tries again on the next start. Replaced files are not wiped from the disk, so traces of an older readable history may be recoverable. Backups made before 0.5.0 stay readable.

Locking with Ctrl+L or after a time without use covers the window while GlassApp keeps running to receive calls and messages, so the open key stays in memory until you quit. WebView data, such as preferences, the profile photo and cached pictures, is not encrypted. Use a private Windows account and device encryption. Privacy mode covers the window on focus loss and hides notification details. It is not a lock.

The client connects to WhatsApp services for linking, synchronization, calls and media. Opening external links contacts the selected site. Link previews are read from the page itself, which shows its owner this computer's address: well-known sites load when the message comes into view, and any other site only after a click. Local network addresses are never contacted. GlassApp asks GitHub for its published versions shortly after opening and every 12 hours, which shows GitHub this computer's address and nothing about your account. Turn it off in **Ajustes → Acerca de** to contact GitHub only when you press the button. Microphone access is used for voice notes and calls, and the camera only while it is on in a video call. Playing a status tells WhatsApp it was seen, so its author can know, unless read receipts are turned off for the account. Desktop notifications can show sender names and message content when privacy mode is off and GlassApp is not locked.

Closing to the Windows tray and starting at sign-in are optional. Use the tray menu to quit completely. Automatic startup applies to the current Windows user and persists after WhatsApp sign-out. Disable it in Settings before switching accounts if desired.

## Sign out

In **Ajustes → Cerrar sesión**, choose whether to erase history before confirming. GlassApp restarts to stop the previous session and finish cleanup. If remote deregistration is unconfirmed, review linked devices on your phone. Keeping history allows the same account to reuse it. Linking a different account clears the previous workspace. Downloaded files, Windows notifications, external backups and system caches can survive sign-out. Logical deletion is not a guarantee of forensic erasure.

## Resumen en español

Las bases locales contienen claves, conversaciones y archivos, y están cifradas. Sin contraseña, la clave solo la protege tu usuario de Windows; con contraseña, los archivos no se abren sin ella y nadie puede recuperarla. Las copias hechas antes de la versión 0.5.0 siguen sin cifrar. Las preferencias, la foto de perfil y las imágenes en caché de la ventana no se cifran. La foto que acompaña a un aviso de Windows pasa sin cifrar por la carpeta temporal y se borra a los dos minutos o, si GlassApp se cierra antes, la próxima vez que se abre. Las vistas previas de enlaces se leen de la propia página: los sitios conocidos se cargan solos y los demás solo con un clic, porque la página ve la dirección de este equipo. GlassApp consulta GitHub al abrir y cada 12 horas para avisar de versiones nuevas; se puede quitar en Ajustes, Acerca de. Al reproducir un estado, WhatsApp sabe que se vio y su autor también puede saberlo, salvo que la cuenta tenga desactivadas las confirmaciones de lectura. El modo de privacidad oculta la ventana al perder el foco y limita el contenido de los avisos. En Ajustes puedes cerrar sesión conservando el historial o borrándolo. Otra cuenta reemplaza el historial anterior. Las descargas y copias externas se conservan. Si WhatsApp no confirma la desvinculación, revisa los dispositivos vinculados en el teléfono.
