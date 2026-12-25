//! Encryption of the local databases and the optional password.
//!
//! Both databases use SQLCipher with one random key. The key is kept in `vault.json`, sealed by
//! Windows for the current user. With a password it is first encrypted with a key derived from
//! it, so nobody can open the files without the password, not even from the same Windows user.
use crate::AppState;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce, aead::Aead};
use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};
use tauri::{AppHandle, Emitter, Manager, State};
use zeroize::{Zeroize, Zeroizing};

pub const DATA_DB: &str = "glassapp_data.db";
pub const SESSION_DB: &str = "wa_session.db";
const VAULT_FILE: &str = "vault.json";
/// Written when the person chooses to start over; the files go before anything opens them.
const RESET_FILE: &str = "vault.reset";
const PLAIN_HEADER: &[u8; 16] = b"SQLite format 3\0";
const MIN_PASSWORD: usize = 6;
const WRONG_PASSWORD: &str = "La contraseña no es correcta.";

/// The key of the databases. Copies are wiped from memory when dropped.
#[derive(Clone)]
pub struct DbKey(Arc<Zeroizing<[u8; 32]>>);

impl DbKey {
    fn random() -> Result<Self> {
        Ok(Self(Arc::new(Zeroizing::new(random()?))))
    }

    fn from_bytes(bytes: &[u8]) -> Result<Self> {
        let bytes: [u8; 32] = bytes.try_into().map_err(|_| anyhow!("la clave guardada está dañada"))?;
        Ok(Self(Arc::new(Zeroizing::new(bytes))))
    }

    /// SQLCipher's notation for a key used as it is, without deriving it again.
    fn literal(&self) -> Zeroizing<String> {
        let mut text = Zeroizing::new(String::with_capacity(67));
        text.push_str("x'");
        for byte in self.0.iter() {
            text.push_str(&format!("{byte:02x}"));
        }
        text.push('\'');
        text
    }

    /// The first statement of every connection to an encrypted database.
    pub fn pragma(&self) -> Zeroizing<String> {
        Zeroizing::new(format!("PRAGMA key = \"{}\";", self.literal().as_str()))
    }
}

/// Gives a new connection its key. `None` is for databases that are not encrypted.
pub fn apply_key(conn: &Connection, key: Option<&DbKey>) -> Result<()> {
    if let Some(key) = key {
        conn.execute_batch(&key.pragma())?;
        conn.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))
            .context("la clave no abre la base de datos")?;
    }
    Ok(())
}

/// The database of the linked device, which the WhatsApp library manages.
#[derive(Clone)]
pub struct SessionDb {
    pub path: PathBuf,
    pub key: Option<DbKey>,
}

impl SessionDb {
    pub fn open_read_only(&self) -> Result<Connection> {
        let conn = Connection::open_with_flags(&self.path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .with_context(|| format!("failed to open session DB {}", self.path.display()))?;
        apply_key(&conn, self.key.as_ref())?;
        Ok(conn)
    }
}

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|e| anyhow!("no hay números aleatorios: {e}"))?;
    Ok(bytes)
}

#[derive(Serialize, Deserialize, Clone)]
struct PasswordParams {
    salt: String,
    nonce: String,
    memory_kib: u32,
    passes: u32,
}

#[derive(Serialize, Deserialize, Clone)]
struct VaultFile {
    version: u32,
    /// The key, or the key encrypted with the password, sealed by Windows.
    sealed: String,
    password: Option<PasswordParams>,
}

fn derive(password: &str, params: &PasswordParams) -> Result<Zeroizing<[u8; 32]>> {
    let salt = BASE64.decode(&params.salt)?;
    // Values from a damaged file must not make this run forever or take all the memory.
    if !(8 * 1024..=1024 * 1024).contains(&params.memory_kib) || !(1..=16).contains(&params.passes) {
        bail!("los datos de la contraseña están dañados");
    }
    let settings = argon2::Params::new(params.memory_kib, params.passes, 1, Some(32))
        .map_err(|e| anyhow!("argon2: {e}"))?;
    let mut out = Zeroizing::new([0u8; 32]);
    argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, settings)
        .hash_password_into(password.as_bytes(), &salt, out.as_mut())
        .map_err(|e| anyhow!("argon2: {e}"))?;
    Ok(out)
}

fn cipher(password: &str, params: &PasswordParams) -> Result<(Aes256Gcm, [u8; 12])> {
    let key = derive(password, params)?;
    let nonce: [u8; 12] = BASE64
        .decode(&params.nonce)?
        .try_into()
        .map_err(|_| anyhow!("los datos de la contraseña están dañados"))?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|e| anyhow!("aes: {e}"))?;
    Ok((cipher, nonce))
}

impl VaultFile {
    fn seal(key: &DbKey, password: Option<&str>) -> Result<Self> {
        let (mut secret, params) = match password {
            None => (key.0.to_vec(), None),
            Some(password) => {
                let params = PasswordParams {
                    salt: BASE64.encode(random::<16>()?),
                    nonce: BASE64.encode(random::<12>()?),
                    memory_kib: 64 * 1024,
                    passes: 3,
                };
                let (cipher, nonce) = cipher(password, &params)?;
                let wrapped = cipher
                    .encrypt(&Nonce::from(nonce), key.0.as_slice())
                    .map_err(|e| anyhow!("aes: {e}"))?;
                (wrapped, Some(params))
            }
        };
        let sealed = os_seal(&secret);
        secret.zeroize();
        Ok(Self { version: 1, sealed: BASE64.encode(sealed?), password: params })
    }

    /// `Ok(None)` means the password is wrong.
    fn open(&self, password: Option<&str>) -> Result<Option<DbKey>> {
        if self.version != 1 {
            bail!("estos datos son de una versión más nueva de GlassApp");
        }
        let secret = Zeroizing::new(os_unseal(&BASE64.decode(&self.sealed)?)?);
        let Some(params) = &self.password else {
            return DbKey::from_bytes(&secret).map(Some);
        };
        let (cipher, nonce) = cipher(password.unwrap_or_default(), params)?;
        match cipher.decrypt(&Nonce::from(nonce), secret.as_slice()) {
            Ok(key) => DbKey::from_bytes(&Zeroizing::new(key)).map(Some),
            Err(_) => Ok(None),
        }
    }

    fn read(dir: &Path) -> Result<Option<Self>> {
        match fs::read(dir.join(VAULT_FILE)) {
            Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes).context("vault.json está dañado")?)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Replaces the file in one step: a power cut leaves either the old one or the new one.
    fn write(&self, dir: &Path) -> Result<()> {
        let temporary = dir.join("vault.json.new");
        let mut file = fs::File::create(&temporary)?;
        file.write_all(&serde_json::to_vec_pretty(self)?)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, dir.join(VAULT_FILE))?;
        Ok(())
    }
}

#[cfg(windows)]
fn dpapi(data: &[u8], seal: bool) -> Result<Vec<u8>> {
    use windows::Win32::{
        Foundation::{HLOCAL, LocalFree},
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };
    let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: `input` points to `data` for the whole call, and Windows allocates `output`, which
    // is copied, wiped and freed once below.
    unsafe {
        if seal {
            CryptProtectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut output)?;
        } else {
            CryptUnprotectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut output)?;
        }
        let bytes = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let copy = bytes.to_vec();
        bytes.zeroize();
        LocalFree(Some(HLOCAL(output.pbData.cast())));
        Ok(copy)
    }
}

#[cfg(windows)]
fn os_seal(data: &[u8]) -> Result<Vec<u8>> {
    dpapi(data, true).context("Windows no pudo proteger la clave")
}

#[cfg(windows)]
fn os_unseal(data: &[u8]) -> Result<Vec<u8>> {
    dpapi(data, false).context("Windows no reconoce la clave: puede ser de otro usuario o de otro equipo")
}

#[cfg(not(windows))]
fn os_seal(_: &[u8]) -> Result<Vec<u8>> {
    bail!("solo disponible en Windows")
}

#[cfg(not(windows))]
fn os_unseal(_: &[u8]) -> Result<Vec<u8>> {
    bail!("solo disponible en Windows")
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    name.into()
}

fn remove(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Whether this is a database that anyone could read. Missing and empty files are not.
fn is_plain(path: &Path) -> std::io::Result<bool> {
    let mut header = [0u8; 16];
    match fs::File::open(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
        Ok(mut file) => match file.read_exact(&mut header) {
            Ok(()) => Ok(&header == PLAIN_HEADER),
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => Ok(false),
            Err(e) => Err(e),
        },
    }
}

fn is_encrypted(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|m| m.len() > 0) && matches!(is_plain(path), Ok(false))
}

fn row_counts(conn: &Connection) -> Result<Vec<(String, i64)>> {
    let mut stmt = conn.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )?;
    let names = stmt.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    names
        .into_iter()
        .map(|name| {
            let sql = format!("SELECT count(*) FROM \"{}\"", name.replace('"', "\"\""));
            let count = conn.query_row(&sql, [], |row| row.get(0))?;
            Ok((name, count))
        })
        .collect()
}

/// Makes an encrypted copy, checks it, and only then puts it in place of the original.
fn encrypt_file(path: &Path, key: &DbKey) -> Result<()> {
    let copy = with_suffix(path, ".cifrando");
    for suffix in ["", "-wal", "-shm", "-journal"] {
        remove(&with_suffix(&copy, suffix))?;
    }
    if !is_plain(path)? {
        return Ok(());
    }
    let result = (|| -> Result<()> {
        let plain = Connection::open(path)?;
        plain.busy_timeout(std::time::Duration::from_secs(5))?;
        // Everything still waiting in the journal goes into the file first.
        let mode: String = plain.query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))?;
        if mode != "delete" {
            bail!("la base de datos está en uso");
        }
        let target = copy.to_str().ok_or_else(|| anyhow!("la ruta no es válida"))?;
        plain.execute("ATTACH DATABASE ?1 AS cifrada KEY ?2", rusqlite::params![target, key.literal().as_str()])?;
        plain.query_row("SELECT sqlcipher_export('cifrada')", [], |_| Ok(()))?;
        for pragma in ["user_version", "application_id"] {
            let value: i64 = plain.query_row(&format!("PRAGMA main.{pragma}"), [], |row| row.get(0))?;
            plain.execute_batch(&format!("PRAGMA cifrada.{pragma} = {value};"))?;
        }
        plain.execute_batch("DETACH DATABASE cifrada;")?;
        let before = row_counts(&plain)?;
        plain.close().map_err(|(_, e)| e)?;

        let check = Connection::open(&copy)?;
        apply_key(&check, Some(key))?;
        let state: String = check.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
        if state != "ok" || row_counts(&check)? != before {
            bail!("la copia cifrada no coincide con el original");
        }
        check.close().map_err(|(_, e)| e)?;
        fs::File::options().write(true).open(&copy)?.sync_all()?;
        Ok(())
    })();
    if let Err(e) = result {
        let _ = remove(&copy);
        return Err(e);
    }
    for suffix in ["-wal", "-shm", "-journal"] {
        remove(&with_suffix(path, suffix))?;
    }
    fs::rename(&copy, path)?;
    Ok(())
}

/// Encrypts what is still readable and says which key opens the file. A failure, such as a full
/// disk, leaves the original in use so nobody is locked out of their chats.
fn prepare(path: &Path, key: &DbKey) -> Result<Option<DbKey>> {
    if let Err(e) = encrypt_file(path, key) {
        log::error!("Could not encrypt {}: {e:#}", path.display());
    }
    Ok(if is_plain(path)? { None } else { Some(key.clone()) })
}

#[derive(Clone, Copy, PartialEq, Serialize, Debug)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Opening,
    /// First start with an older, readable history.
    Encrypting,
    Locked,
    Ready,
    Failed,
}

struct Inner {
    phase: Phase,
    error: Option<String>,
    has_password: bool,
    encrypted: bool,
    key: Option<DbKey>,
    instance: Option<fs::File>,
}

pub struct Vault {
    dir: PathBuf,
    inner: Mutex<Inner>,
    /// One password check or change at a time.
    busy: tokio::sync::Mutex<()>,
}

#[derive(Serialize, Clone)]
pub struct VaultState {
    phase: Phase,
    error: Option<String>,
    has_password: bool,
    encrypted: bool,
}

impl Vault {
    pub fn new(dir: PathBuf, instance: fs::File) -> Self {
        Self {
            dir,
            inner: Mutex::new(Inner {
                phase: Phase::Opening,
                error: None,
                has_password: false,
                encrypted: false,
                key: None,
                instance: Some(instance),
            }),
            busy: tokio::sync::Mutex::new(()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn state(&self) -> VaultState {
        let inner = self.lock();
        VaultState {
            phase: inner.phase,
            error: inner.error.clone(),
            has_password: inner.has_password,
            encrypted: inner.encrypted,
        }
    }

    pub fn is_locked(&self) -> bool {
        self.lock().phase == Phase::Locked
    }
}

fn change(app: &AppHandle, f: impl FnOnce(&mut Inner)) {
    let vault = app.state::<Vault>();
    f(&mut vault.lock());
    let _ = app.emit_to("main", "vault:state", vault.state());
}

fn erase_if_asked(dir: &Path) -> Result<()> {
    if !dir.join(RESET_FILE).exists() {
        return Ok(());
    }
    for name in [DATA_DB, SESSION_DB] {
        for suffix in ["", "-wal", "-shm", "-journal", ".cifrando"] {
            remove(&with_suffix(&dir.join(name), suffix))?;
        }
    }
    remove(&dir.join(VAULT_FILE))?;
    // Last, so an interrupted attempt starts again.
    remove(&dir.join(RESET_FILE))?;
    Ok(())
}

/// The key when no password is needed, creating it the first time.
fn initial_key(dir: &Path) -> Result<(Option<DbKey>, bool)> {
    match VaultFile::read(dir)? {
        Some(file) if file.password.is_some() => Ok((None, true)),
        Some(file) => Ok((file.open(None)?, false)),
        None => {
            if [DATA_DB, SESSION_DB].iter().any(|name| is_encrypted(&dir.join(name))) {
                bail!("falta el archivo vault.json, que guarda la clave de tu historial");
            }
            let key = DbKey::random()?;
            let file = VaultFile::seal(&key, None)?;
            file.write(dir)?;
            // Nothing is encrypted with a key that cannot be read back.
            let saved = VaultFile::read(dir)?.and_then(|f| f.open(None).ok().flatten());
            if saved.is_none_or(|saved| saved.0.as_slice() != key.0.as_slice()) {
                bail!("no se pudo guardar la clave");
            }
            Ok((Some(key), false))
        }
    }
}

/// Runs on its own thread at startup: encrypting an older history takes a while.
pub fn start(app: &AppHandle) {
    let dir = app.state::<Vault>().dir.clone();
    let first = erase_if_asked(&dir).and_then(|()| initial_key(&dir));
    let result = match first {
        Ok((Some(key), _)) => open_workspace(app, key),
        Ok((None, _)) => {
            change(app, |v| {
                v.has_password = true;
                v.phase = Phase::Locked;
            });
            return;
        }
        Err(e) => Err(e),
    };
    if let Err(e) = result {
        fail(app, &e);
    }
}

fn fail(app: &AppHandle, error: &anyhow::Error) {
    log::error!("Could not open the workspace: {error:#}");
    change(app, |v| {
        v.phase = Phase::Failed;
        v.error = Some(format!("{error:#}"));
    });
}

fn open_workspace(app: &AppHandle, key: DbKey) -> Result<()> {
    let vault = app.state::<Vault>();
    let (data, session) = (vault.dir.join(DATA_DB), vault.dir.join(SESSION_DB));
    if is_plain(&data)? || is_plain(&session)? {
        change(app, |v| v.phase = Phase::Encrypting);
    }
    let data_key = prepare(&data, &key)?;
    let session_key = prepare(&session, &key)?;
    let encrypted = data_key.is_some() && session_key.is_some();
    let db = Arc::new(crate::db::DataStore::open_with_key(&data, data_key.as_ref())?);
    let wa = Arc::new(crate::wa::WhatsAppManager::new(app.clone(), Arc::clone(&db), SessionDb { path: session, key: session_key }));
    let instance = vault.lock().instance.take().ok_or_else(|| anyhow!("GlassApp ya está abierta"))?;
    app.manage(AppState { db, wa, _instance: instance });
    change(app, |v| {
        v.key = Some(key);
        v.encrypted = encrypted;
        v.phase = Phase::Ready;
        v.error = None;
    });
    Ok(())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn vault_state(vault: State<'_, Vault>) -> VaultState {
    vault.state()
}

#[tauri::command]
pub async fn unlock_vault(app: AppHandle, password: String) -> Result<(), String> {
    let password = Zeroizing::new(password);
    let vault = app.state::<Vault>();
    let _one = vault.busy.lock().await;
    if !vault.is_locked() {
        return Ok(());
    }
    let handle = app.clone();
    blocking(move || {
        let vault = handle.state::<Vault>();
        let file = VaultFile::read(&vault.dir)?.ok_or_else(|| anyhow!("falta el archivo vault.json"))?;
        let key = file.open(Some(&password))?.ok_or_else(|| anyhow!(WRONG_PASSWORD))?;
        if handle.try_state::<AppState>().is_some() {
            change(&handle, |v| v.phase = Phase::Ready);
        } else {
            change(&handle, |v| v.phase = Phase::Opening);
            if let Err(e) = open_workspace(&handle, key) {
                fail(&handle, &e);
            }
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub fn lock_vault(app: AppHandle) -> Result<(), String> {
    let state = app.state::<Vault>().state();
    if !state.has_password {
        return Err("Primero crea una contraseña.".into());
    }
    if state.phase == Phase::Ready {
        change(&app, |v| v.phase = Phase::Locked);
        // With the main window covered, a call is answered from the small one.
        crate::call_popup::refresh(&app);
    }
    Ok(())
}

/// Creates, changes or, with an empty `next`, removes the password.
#[tauri::command]
pub async fn set_vault_password(app: AppHandle, current: Option<String>, next: Option<String>) -> Result<(), String> {
    let (current, next) = (current.map(Zeroizing::new), next.map(Zeroizing::new));
    let vault = app.state::<Vault>();
    let _one = vault.busy.lock().await;
    let state = vault.state();
    if state.phase != Phase::Ready {
        return Err("GlassApp está bloqueada.".into());
    }
    if next.is_some() && !state.encrypted {
        return Err("Tu historial todavía no está cifrado. Libera espacio en el disco y reinicia GlassApp.".into());
    }
    if next.as_ref().is_some_and(|p| p.chars().count() < MIN_PASSWORD) {
        return Err(format!("Usa al menos {MIN_PASSWORD} caracteres."));
    }
    let handle = app.clone();
    blocking(move || {
        let vault = handle.state::<Vault>();
        let key = vault.lock().key.clone().ok_or_else(|| anyhow!("GlassApp está bloqueada."))?;
        let file = VaultFile::read(&vault.dir)?.ok_or_else(|| anyhow!("falta el archivo vault.json"))?;
        if file.password.is_some() && file.open(current.as_ref().map(|p| p.as_str()))?.is_none() {
            bail!(WRONG_PASSWORD);
        }
        let next = next.as_ref().map(|p| p.as_str());
        let sealed = VaultFile::seal(&key, next)?;
        // The new file must open before it replaces the one that works.
        if sealed.open(next)?.is_none_or(|k| k.0.as_slice() != key.0.as_slice()) {
            bail!("no se pudo guardar la contraseña");
        }
        sealed.write(&vault.dir)?;
        change(&handle, |v| v.has_password = next.is_some());
        Ok(())
    })
    .await
}

/// The way out of a forgotten password: erases what is on this computer and restarts.
#[tauri::command]
pub fn reset_vault(app: AppHandle) -> Result<(), String> {
    let vault = app.state::<Vault>();
    if !matches!(vault.state().phase, Phase::Locked | Phase::Failed) {
        return Err("GlassApp no está bloqueada.".into());
    }
    fs::write(vault.dir.join(RESET_FILE), b"").map_err(|e| e.to_string())?;
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new() -> Self {
            let name = BASE64.encode(random::<9>().unwrap()).replace(['/', '+', '='], "_");
            let dir = std::env::temp_dir().join(format!("glassapp-vault-{name}"));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn sample(path: &Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA user_version = 7;
             CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); CREATE TABLE empty (id INTEGER);
             INSERT INTO notes (body) VALUES ('texto-secreto-uno'), ('dos');",
        )
        .unwrap();
        // Leaves the rows only in the journal, as after a crash.
        std::mem::forget(conn);
    }

    #[test]
    fn encrypting_keeps_every_row_and_hides_the_text() {
        let dir = Folder::new();
        let source = dir.0.join("source.db");
        sample(&source);
        let path = dir.0.join("data.db");
        fs::copy(&source, &path).unwrap();
        fs::copy(with_suffix(&source, "-wal"), with_suffix(&path, "-wal")).unwrap();
        let key = DbKey::random().unwrap();
        assert!(is_plain(&path).unwrap());
        assert!(prepare(&path, &key).unwrap().is_some());
        assert!(!is_plain(&path).unwrap());
        assert!(!with_suffix(&path, ".cifrando").exists());
        assert!(!with_suffix(&path, "-wal").exists());
        let bytes = fs::read(&path).unwrap();
        assert!(!bytes.windows(13).any(|w| w == b"texto-secreto"));

        let conn = Connection::open(&path).unwrap();
        apply_key(&conn, Some(&key)).unwrap();
        assert_eq!(row_counts(&conn).unwrap(), [("empty".to_string(), 0), ("notes".to_string(), 2)]);
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, 7);
        drop(conn);
        // A second start changes nothing, and another key does not open it.
        let before = fs::read(&path).unwrap();
        prepare(&path, &key).unwrap();
        assert_eq!(fs::read(&path).unwrap(), before);
        let conn = Connection::open(&path).unwrap();
        assert!(apply_key(&conn, Some(&DbKey::random().unwrap())).is_err());
    }

    #[test]
    fn a_failed_encryption_keeps_the_original() {
        let dir = Folder::new();
        let path = dir.0.join("data.db");
        let mut damaged = PLAIN_HEADER.to_vec();
        damaged.resize(4096, 9);
        fs::write(&path, &damaged).unwrap();
        assert!(prepare(&path, &DbKey::random().unwrap()).unwrap().is_none());
        assert_eq!(fs::read(&path).unwrap(), damaged);
        assert!(!with_suffix(&path, ".cifrando").exists());
    }

    #[test]
    fn a_leftover_copy_is_discarded() {
        let dir = Folder::new();
        let path = dir.0.join("data.db");
        Connection::open(&path).unwrap().execute_batch("CREATE TABLE a (b);").unwrap();
        fs::write(with_suffix(&path, ".cifrando"), b"half a copy").unwrap();
        assert!(prepare(&path, &DbKey::random().unwrap()).unwrap().is_some());
        assert!(!with_suffix(&path, ".cifrando").exists());
    }

    #[cfg(windows)]
    #[test]
    fn the_password_protects_the_key() {
        let dir = Folder::new();
        let (key, locked) = initial_key(&dir.0).unwrap();
        let key = key.unwrap();
        assert!(!locked);
        // The same key comes back on the next start.
        assert_eq!(initial_key(&dir.0).unwrap().0.unwrap().0.as_slice(), key.0.as_slice());

        VaultFile::seal(&key, Some("mi contraseña")).unwrap().write(&dir.0).unwrap();
        let (none, locked) = initial_key(&dir.0).unwrap();
        assert!(none.is_none() && locked);
        let file = VaultFile::read(&dir.0).unwrap().unwrap();
        assert!(file.open(None).unwrap().is_none());
        assert!(file.open(Some("otra")).unwrap().is_none());
        assert_eq!(file.open(Some("mi contraseña")).unwrap().unwrap().0.as_slice(), key.0.as_slice());
        // Removing the mark of the password does not skip it.
        let forged = VaultFile { password: None, ..file };
        assert!(forged.open(None).is_err());
    }

    #[test]
    fn a_missing_key_is_not_replaced() {
        let dir = Folder::new();
        fs::write(dir.0.join(DATA_DB), [7u8; 4096]).unwrap();
        assert!(initial_key(&dir.0).is_err());
        assert!(!dir.0.join(VAULT_FILE).exists());
    }

    /// The WhatsApp library opens, writes and reopens its database with our key.
    #[test]
    fn the_session_store_works_encrypted() {
        let dir = Folder::new();
        let session = SessionDb { path: dir.0.join(SESSION_DB), key: Some(DbKey::random().unwrap()) };
        let runtime = tokio::runtime::Runtime::new().unwrap();
        for _ in 0..2 {
            let store = runtime.block_on(crate::wa::open_session_store(&session)).unwrap();
            drop(store);
        }
        assert!(is_encrypted(&session.path));
        let tables = row_counts(&session.open_read_only().unwrap()).unwrap();
        assert!(tables.iter().any(|(name, _)| name == "lid_pn_mapping"));
        let other = SessionDb { key: Some(DbKey::random().unwrap()), ..session.clone() };
        assert!(other.open_read_only().is_err());
    }

    /// On a disposable copy of a real folder, printing only totals:
    /// `GLASSAPP_COPY=... cargo test --lib real_copy -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_copy_survives_encryption() {
        let dir = PathBuf::from(std::env::var("GLASSAPP_COPY").unwrap());
        let key = DbKey::random().unwrap();
        for name in [DATA_DB, SESSION_DB] {
            let path = dir.join(name);
            let start = std::time::Instant::now();
            let before = {
                let conn = Connection::open(&path).unwrap();
                row_counts(&conn).unwrap()
            };
            assert!(prepare(&path, &key).unwrap().is_some());
            let took = start.elapsed();
            assert!(is_encrypted(&path));
            let conn = Connection::open(&path).unwrap();
            apply_key(&conn, Some(&key)).unwrap();
            assert_eq!(row_counts(&conn).unwrap(), before);
            let rows: i64 = before.iter().map(|(_, n)| n).sum();
            println!("{name}: {} tables, {rows} rows, {took:?}", before.len());
        }
        let start = std::time::Instant::now();
        let db = crate::db::DataStore::open_with_key(dir.join(DATA_DB), Some(&key)).unwrap();
        println!("open {:?}", start.elapsed());
        let start = std::time::Instant::now();
        println!("chats {} in {:?}", db.list_chats().unwrap().len(), start.elapsed());
        let session = SessionDb { path: dir.join(SESSION_DB), key: Some(key) };
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(crate::wa::open_session_store(&session)).unwrap();
    }

    #[test]
    fn starting_over_only_happens_when_asked() {
        let dir = Folder::new();
        let other = dir.0.join("glassapp.exe");
        for name in [DATA_DB, SESSION_DB, VAULT_FILE, "glassapp.exe"] {
            fs::write(dir.0.join(name), b"x").unwrap();
        }
        erase_if_asked(&dir.0).unwrap();
        assert!(dir.0.join(DATA_DB).exists());
        fs::write(dir.0.join(RESET_FILE), b"").unwrap();
        erase_if_asked(&dir.0).unwrap();
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
        assert!(other.exists());
    }
}
