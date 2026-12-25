use super::*;

pub(super) async fn remove_session_files(path: &Path) -> Result<()> {
    for suffix in ["-wal", "-shm", "-journal", ""] {
        let mut candidate = path.as_os_str().to_os_string();
        candidate.push(suffix);
        for attempt in 0..5 {
            match std::fs::remove_file(&candidate) {
                Ok(()) => break,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                Err(_) if attempt < 4 => tokio::time::sleep(Duration::from_millis(180)).await,
                Err(e) => {
                    return Err(anyhow!(
                        "No se pudo eliminar la sesión local. Cierra otras instancias y reintenta. {e}"
                    ));
                }
            }
        }
    }
    Ok(())
}

pub(super) fn start_backfills(db: &Arc<DataStore>, app: &AppHandle) {
    match db.mark_self_chat_read() {
        Ok(0) => {}
        Ok(_) => {
            let _ = app.emit("wa:chats_reloaded", ());
        }
        Err(e) => warn!("Could not update the chat with yourself: {e}"),
    }

    // One-time clean-up of photos and videos stored twice (normal and HD copy)
    if db.get_meta("merge_hd_copies_v1").as_deref() != Some("1") {
        let merge_db = Arc::clone(db);
        let merge_app = app.clone();
        tokio::task::spawn_blocking(move || match catchup::merge_stored_companions(&merge_db) {
            Ok(merged) => {
                info!("Joined {merged} duplicated photo(s) and video(s)");
                let _ = merge_db.set_meta("merge_hd_copies_v1", "1");
                if merged > 0 {
                    let _ = merge_app.emit("wa:chats_reloaded", ());
                }
            }
            Err(e) => warn!("Could not join duplicated media: {e}"),
        });
    }

    // Run one-time startup backfill for cached media thumbnails & business messages
    if db.get_meta("backfill_raw_messages_v2").as_deref() != Some("1") {
        let backfill_db = Arc::clone(db);
        let backfill_app = app.clone();
        tokio::task::spawn_blocking(move || {
            run_backfill_raw_messages_v1(&backfill_db, &backfill_app);
        });
    }

    // Run one-time startup backfill for video/image thumbnails (including PTV & deeply wrapped media)
    if db.get_meta("backfill_video_thumbnails_v2").as_deref() != Some("1") {
        let backfill_db = Arc::clone(db);
        let backfill_app = app.clone();
        tokio::task::spawn_blocking(move || {
            run_backfill_video_thumbnails_v2(&backfill_db, &backfill_app);
        });
    }

    // Run one-time startup backfill to upgrade saved poll messages from `unsupported` to `poll`
    if db.get_meta("backfill_polls_v1").as_deref() != Some("1") {
        let backfill_db = Arc::clone(db);
        let backfill_app = app.clone();
        tokio::task::spawn_blocking(move || {
            run_backfill_polls_v1(&backfill_db, &backfill_app);
        });
    }

    // Run one-time startup backfill to reclassify GIF videos (`gif_playback == true`) as `kind = 'gif'`
    if db.get_meta("backfill_gifs_v1").as_deref() != Some("1") {
        let backfill_db = Arc::clone(db);
        let backfill_app = app.clone();
        tokio::task::spawn_blocking(move || {
            run_backfill_gifs_v1(&backfill_db, &backfill_app);
        });
    }

    // Run one-time startup cleanup to remove sandwiched `album_message` unsupported stubs
    if db.get_meta("cleanup_album_stubs_v1").as_deref() != Some("1") {
        let cleanup_db = Arc::clone(db);
        tokio::task::spawn_blocking(move || match cleanup_db.cleanup_album_stubs() {
            Ok(deleted) => {
                info!("cleanup_album_stubs_v1 complete: removed {deleted} album stub messages");
                if let Err(e) = cleanup_db.set_meta("cleanup_album_stubs_v1", "1") {
                    warn!("Failed to persist cleanup_album_stubs_v1 flag: {e}");
                }
            }
            Err(e) => {
                warn!("cleanup_album_stubs_v1 failed: {e}");
            }
        });
    }

    // Run one-time startup backfill for Meta AI rich response messages (`rich_response_message` / `bot_invoke_message`)
    if db.get_meta("backfill_meta_ai_v1").as_deref() != Some("1") {
        let backfill_db = Arc::clone(db);
        let backfill_app = app.clone();
        tokio::task::spawn_blocking(move || {
            run_backfill_meta_ai_v1(&backfill_db, &backfill_app);
        });
    }

    // Run one-time startup seed for saved_stickers from already-downloaded sticker messages
    if db.get_meta("seed_saved_stickers_v2").as_deref() != Some("1") {
        let seed_db = Arc::clone(db);
        tokio::task::spawn_blocking(
            move || match seed_db.seed_saved_stickers_from_messages(40) {
                Ok(seeded) => {
                    info!("seed_saved_stickers_v1 complete: seeded {seeded} stickers");
                    if let Err(e) = seed_db.set_meta("seed_saved_stickers_v2", "1") {
                        warn!("Failed to persist seed_saved_stickers_v1 flag: {e}");
                    }
                }
                Err(e) => {
                    warn!("seed_saved_stickers_v1 failed: {e}");
                }
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_the_session_and_its_sidecars_are_removed() {
        let folder = std::env::temp_dir().join(format!(
            "glassapp-session-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&folder).unwrap();
        let session = folder.join("wa_session.db");
        let history = folder.join("glassapp_data.db");
        std::fs::write(&history, b"test").unwrap();
        for suffix in ["", "-wal", "-shm", "-journal"] {
            std::fs::write(folder.join(format!("wa_session.db{suffix}")), b"test").unwrap();
        }
        remove_session_files(&session).await.unwrap();
        remove_session_files(&session).await.unwrap();
        assert_eq!(std::fs::read(&history).unwrap(), b"test");
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
        std::fs::create_dir(&session).unwrap();
        assert!(remove_session_files(&session).await.is_err());
        std::fs::remove_dir(&session).unwrap();
        std::fs::remove_file(history).unwrap();
        std::fs::remove_dir(folder).unwrap();
    }
}
