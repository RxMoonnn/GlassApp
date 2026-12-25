# Architecture

The React shell in `src/App.tsx` subscribes to Tauri events and loads the workspace after the backend confirms the account. `src/api.ts` provides the typed command boundary. Browser fixtures in `src/demo.ts` are excluded from desktop builds.

Rust commands in `src-tauri/src/lib.rs` check the session before dispatch. `wa.rs` manages protocol events, synchronization and call handles. `wa/maintenance.rs` handles session file cleanup and backfills. `vault.rs` owns the key of both databases, encrypts an older history and opens the workspace, so `AppState` does not exist until the password is given. `db.rs` owns the SQLite connection and transaction boundaries. `call_audio.rs` bridges CPAL devices to the call engine. `downloads.rs` validates filenames, enforces size limits, creates files exclusively and checks the download registry before opening them.

## Account lifecycle

1. Startup acquires the workspace lock, asks for the password if there is one, opens the encrypted databases and processes any pending sign-out.
2. Pairing alone keeps application data inaccessible. A connected event supplies the account identifier.
3. Binding preserves the same owner's workspace or replaces a different owner's data transactionally. An unowned, populated database fails closed.
4. Sign-out records intent before network operations and restarts the process. A cleanup failure leaves the marker in place for retry.

## Testing boundaries

SQLite tests use in-memory stores. Filesystem tests allocate unique temporary directories. Node tests cover TypeScript helpers and the real React components in jsdom. Drag, paste and file picker events use synthetic files and never contact WhatsApp. Native device permissions, remote message delivery and transport behavior require separate acceptance tests.
