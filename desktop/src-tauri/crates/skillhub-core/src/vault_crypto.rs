//! SkillHub-owned per-space/account data keys. Values remain authenticated ciphertext.
#[cfg(windows)]
use crate::platform_fs::{MetadataExt as _, OpenOptionsExt as _};
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt as _;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt as _, OpenOptionsExt as _};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
use zeroize::Zeroizing;

pub const MISSING: &str = "VAULT_KEY_MISSING: 原数据密钥不可用；值备份也使用同一密钥加密，不能单靠值备份恢复。可使用此前导出的口令加密数据密钥恢复；没有原密钥时，只能保留旧资料后启用新一代密钥，未同步值暂不可读";

pub const INSECURE: &str = "VAULT_KEY_INSECURE: 数据密钥文件不安全；请确认文件属于当前用户、没有额外硬链接，并将权限恢复为 600（Windows 请恢复当前用户的私有 ACL）后重试，不要重置数据密钥";
pub(crate) const IO_ERROR: &str = "VAULT_KEY_IO: 无法读取数据密钥文件，请检查文件与目录访问权限";
pub struct CachedKey {
    stamp: Vec<u64>,
    key: Zeroizing<[u8; 32]>,
}
pub(crate) fn key_cache() -> &'static Mutex<BTreeMap<(PathBuf, String), CachedKey>> {
    static CACHE: OnceLock<Mutex<BTreeMap<(PathBuf, String), CachedKey>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}
pub(crate) fn clean_key_temporaries(directory: &Path) -> Result<(), String> {
    for entry in fs::read_dir(directory).map_err(|_| IO_ERROR)? {
        let entry = entry.map_err(|_| IO_ERROR)?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(".data-key-") && name.ends_with(".tmp") {
            let meta = fs::symlink_metadata(entry.path()).map_err(|_| IO_ERROR)?;
            if meta.is_file()
                && !meta.file_type().is_symlink()
                && meta.uid() == crate::platform_fs::current_uid()
                && meta.nlink() == 1
            {
                fs::remove_file(entry.path()).map_err(|_| IO_ERROR)?;
            }
        }
    }
    Ok(())
}

pub(crate) fn protected_data_exists(directory: &Path) -> bool {
    directory.join("key-created.json").exists()
        || directory.read_dir().is_ok_and(|entries| {
            entries.flatten().any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".credential.json")
            })
        })
        || directory.join("data-key.dpapi.json").exists()
        || directory
            .join("values")
            .read_dir()
            .is_ok_and(|mut entries| entries.next().is_some())
}
pub fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "无法生成加密随机数")?;
    Ok(bytes)
}

// The caller holds the account key lock, including generation creation and recovery.
pub fn data_key(directory: &Path, account: &str) -> Result<Zeroizing<[u8; 32]>, String> {
    match fs::symlink_metadata(directory) {
        Ok(meta)
            if !meta.is_dir()
                || meta.file_type().is_symlink()
                || meta.uid() != crate::platform_fs::current_uid() =>
        {
            return Err(INSECURE.into())
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            crate::runtime_env::ensure_private_directory(directory)?;
            crate::platform_fs::set_private_acl(directory)?;
        }
        Err(_) => return Err(IO_ERROR.into()),
    }
    let path = directory.join("data-key.bin");
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            if !meta.is_file()
                || meta.file_type().is_symlink()
                || meta.nlink() != 1
                || meta.uid() != crate::platform_fs::current_uid()
            {
                return Err(INSECURE.into());
            }
            if meta.len() != 32 {
                return Err(MISSING.into());
            }
            let mut options = OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            options.custom_flags(libc::O_NOFOLLOW);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt as _;
                options.share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ);
            }
            let mut file = options.open(&path).map_err(|_| IO_ERROR)?;
            let current = file.metadata().map_err(|_| IO_ERROR)?;
            if current.dev() != meta.dev()
                || current.ino() != meta.ino()
                || current.nlink() != 1
                || current.uid() != crate::platform_fs::current_uid()
            {
                return Err(INSECURE.into());
            }
            if current.len() != 32 {
                return Err(MISSING.into());
            }
            #[cfg(unix)]
            if current.mode() & 0o777 != 0o600 {
                file.set_permissions(fs::Permissions::from_mode(0o600))
                    .map_err(|_| INSECURE)?;
            }
            #[cfg(unix)]
            let stamp = {
                let current = file.metadata().map_err(|_| IO_ERROR)?;
                vec![
                    current.dev(),
                    current.ino(),
                    current.ctime() as u64,
                    current.ctime_nsec() as u64,
                ]
            };
            #[cfg(windows)]
            let stamp = crate::platform_fs::private_key_stamp(&file).map_err(|_| INSECURE)?;
            // Overlay/persistent-volume filesystems can reuse a ctime tick for
            // consecutive same-length writes. Unix metadata is not sufficient
            // proof that these 32 bytes still match the cached data key.
            #[cfg(unix)]
            let observed = {
                let mut key = Zeroizing::new([0; 32]);
                file.read_exact(&mut *key).map_err(|_| IO_ERROR)?;
                key
            };
            let identity = (path.clone(), account.to_owned());
            let mut cache = key_cache().lock().map_err(|_| IO_ERROR)?;
            if let Some(cached) = cache.get(&identity).filter(|cached| cached.stamp == stamp) {
                #[cfg(windows)]
                return Ok(cached.key.clone());
                #[cfg(unix)]
                if cached.key.as_ref() == observed.as_ref() {
                    return Ok(observed);
                }
            }
            #[cfg(windows)]
            crate::platform_fs::validate_private_key_acl(&file).map_err(|_| INSECURE)?;
            #[cfg(windows)]
            let key = {
                let mut key = Zeroizing::new([0; 32]);
                file.read_exact(&mut *key).map_err(|_| IO_ERROR)?;
                key
            };
            #[cfg(unix)]
            let key = observed;
            cache.insert(
                identity,
                CachedKey {
                    stamp,
                    key: key.clone(),
                },
            );
            Ok(key)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if protected_data_exists(directory) {
                return Err(MISSING.into());
            }
            clean_key_temporaries(directory)?;
            crate::runtime_env::ensure_private_directory(directory)?;
            crate::platform_fs::set_private_acl(directory)?;
            let key = Zeroizing::new(random::<32>()?);
            let temporary = directory.join(format!(".data-key-{}.tmp", uuid::Uuid::new_v4()));
            let result = (|| -> Result<(), String> {
                let mut file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&temporary)
                    .map_err(|_| "无法创建数据密钥文件")?;
                crate::platform_fs::set_private_acl(&temporary)?;
                file.write_all(key.as_ref())
                    .map_err(|_| "无法写入数据密钥文件")?;
                file.sync_all().map_err(|_| "无法同步数据密钥文件")?;
                fs::rename(&temporary, &path).map_err(|_| "无法保存数据密钥文件")?;
                #[cfg(unix)]
                fs::File::open(directory)
                    .and_then(|d| d.sync_all())
                    .map_err(|_| "无法同步数据密钥目录")?;
                crate::runtime_env::write_private_json(&directory.join("key-created.json"), &true)
            })();
            if result.is_err() {
                let _ = fs::remove_file(temporary);
            }
            result?;
            Ok(key)
        }
        Err(_) => Err(IO_ERROR.into()),
    }
}
pub fn generation_location(
    directory: &Path,
    account: &str,
    generation: &str,
) -> Result<(std::path::PathBuf, String), String> {
    if generation == "legacy" {
        return Ok((directory.into(), account.into()));
    }
    uuid::Uuid::parse_str(generation).map_err(|_| "数据密钥代号无效")?;
    Ok((
        directory.join("key-material").join(generation),
        format!("{account}/g/{generation}"),
    ))
}
pub fn data_key_generation(
    directory: &Path,
    account: &str,
    generation: &str,
) -> Result<Zeroizing<[u8; 32]>, String> {
    let (path, account) = generation_location(directory, account, generation)?;
    if generation != "legacy" {
        match fs::symlink_metadata(path.join("data-key.bin")) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(MISSING.into())
            }
            Err(_) => return Err(IO_ERROR.into()),
            Ok(_) => {}
        }
    }
    data_key(&path, &account)
}
pub fn generations(directory: &Path) -> Result<Vec<String>, String> {
    let path = directory.join("key-generations.json");
    let generations: Vec<String> = if path.try_exists().map_err(|_| IO_ERROR)? {
        crate::runtime_env::read_private_json(&path)?
    } else {
        vec!["legacy".into()]
    };
    for generation in &generations {
        generation_location(directory, "scope", generation)?;
    }
    Ok(generations)
}
pub fn new_generation(directory: &Path, account: &str) -> Result<String, String> {
    let generation = uuid::Uuid::new_v4().to_string();
    let (path, account) = generation_location(directory, account, &generation)?;
    crate::runtime_env::ensure_private_directory(&path)?;
    // Preserve previous generations for encrypted backups and recovery.
    let _key = data_key(&path, &account)?;
    crate::runtime_env::write_private_json(&path.join("key-created.json"), &true)?;
    let mut known = generations(directory)?;
    known.push(generation.clone());
    crate::runtime_env::write_private_json(&directory.join("key-generations.json"), &known)?;
    Ok(generation)
}
#[cfg(test)]
pub fn forget_test_key(directory: &Path, _account: &str) {
    let _ = fs::remove_file(directory.join("data-key.bin"));
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Ciphertext {
    nonce: String,
    ciphertext: String,
}

pub(crate) fn cipher(key: &[u8; 32]) -> Result<aead::LessSafeKey, String> {
    aead::UnboundKey::new(&aead::AES_256_GCM, key)
        .map(aead::LessSafeKey::new)
        .map_err(|_| "钥匙加密失败".into())
}

pub fn seal(key: &[u8; 32], aad: &[u8], value: &str) -> Result<Ciphertext, String> {
    let nonce = random::<12>()?;
    let mut bytes = Zeroizing::new(value.as_bytes().to_vec());
    cipher(key)?
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(aad),
            &mut *bytes,
        )
        .map_err(|_| "钥匙加密失败")?;
    Ok(Ciphertext {
        nonce: STANDARD.encode(nonce),
        ciphertext: STANDARD.encode(&*bytes),
    })
}

pub fn open(key: &[u8; 32], aad: &[u8], value: &Ciphertext) -> Result<Zeroizing<String>, String> {
    let nonce: [u8; 12] = STANDARD
        .decode(&value.nonce)
        .map_err(|_| "钥匙密文损坏")?
        .try_into()
        .map_err(|_| "钥匙密文损坏")?;
    let mut bytes = Zeroizing::new(
        STANDARD
            .decode(&value.ciphertext)
            .map_err(|_| "钥匙密文损坏")?,
    );
    let plain = cipher(key)?
        .open_in_place(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(aad),
            &mut bytes,
        )
        .map_err(|_| "钥匙密文认证失败")?;
    let text = std::str::from_utf8(plain).map_err(|_| "钥匙密文损坏")?;
    Ok(Zeroizing::new(text.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn key_file_is_private_stable_and_loss_never_replaces_it() {
        let root = std::env::temp_dir().join(format!("vault-file-{}", uuid::Uuid::new_v4()));
        let key = data_key(&root, "user").unwrap();
        assert_eq!(*data_key(&root, "user").unwrap(), *key);
        assert_eq!(fs::read(root.join("data-key.bin")).unwrap(), key.as_ref());
        #[cfg(unix)]
        {
            assert_eq!(
                fs::metadata(&root).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(root.join("data-key.bin"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        let sealed = seal(&key, b"space/user/key/env/1", "fake-value").unwrap();
        assert_eq!(
            &**open(&key, b"space/user/key/env/1", &sealed).unwrap(),
            "fake-value"
        );
        assert!(open(&key, b"other/user/key/env/1", &sealed).is_err());
        forget_test_key(&root, "user");
        assert!(data_key(&root, "user")
            .unwrap_err()
            .starts_with("VAULT_KEY_MISSING"));
        assert!(!root.join("data-key.bin").exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn creation_cleans_only_stale_key_temporary_files() {
        let root = std::env::temp_dir().join(format!("vault-temp-{}", uuid::Uuid::new_v4()));
        crate::runtime_env::ensure_private_directory(&root).unwrap();
        let stale = root.join(".data-key-old.tmp");
        crate::commands::write_private_file(&stale, "fake-abandoned-material").unwrap();
        fs::write(root.join("keep.txt"), "keep").unwrap();
        data_key(&root, "user").unwrap();
        assert!(!stale.exists());
        assert!(root.join("keep.txt").exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn permissions_are_repaired_and_cache_revalidates_replacements_and_hardlinks() {
        let root = std::env::temp_dir().join(format!("vault-permission-{}", uuid::Uuid::new_v4()));
        let first = data_key(&root, "user").unwrap();
        let path = root.join("data-key.bin");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(*data_key(&root, "user").unwrap(), *first);
        assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        assert!(key_cache()
            .lock()
            .unwrap()
            .contains_key(&(path.clone(), "user".into())));
        let linked = root.join("other-link");
        fs::hard_link(&path, &linked).unwrap();
        assert!(data_key(&root, "user")
            .unwrap_err()
            .starts_with("VAULT_KEY_INSECURE"));
        fs::remove_file(linked).unwrap();
        let replacement = random::<32>().unwrap();
        fs::write(&path, replacement).unwrap();
        assert_eq!(*data_key(&root, "user").unwrap(), replacement);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn malformed_or_linked_files_fail_closed() {
        let root = std::env::temp_dir().join(format!("vault-bad-{}", uuid::Uuid::new_v4()));
        data_key(&root, "user").unwrap();
        fs::write(root.join("data-key.bin"), [0; 31]).unwrap();
        assert!(data_key(&root, "user").is_err());
        #[cfg(unix)]
        {
            fs::remove_file(root.join("data-key.bin")).unwrap();
            std::os::unix::fs::symlink(root.join("elsewhere"), root.join("data-key.bin")).unwrap();
            assert!(data_key(&root, "user")
                .unwrap_err()
                .starts_with("VAULT_KEY_INSECURE"));
        }
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn windows_acl_reads_are_unchanged_and_broad_grants_invalidate_the_cache() {
        use std::process::{Command, Stdio};
        let root = std::env::temp_dir().join(format!("vault-acl-{}", uuid::Uuid::new_v4()));
        let key = data_key(&root, "user").unwrap();
        let path = root.join("data-key.bin");
        let stamp =
            || crate::platform_fs::private_key_stamp(&fs::File::open(&path).unwrap()).unwrap();
        let before = stamp();
        assert_eq!(*data_key(&root, "user").unwrap(), *key);
        assert_eq!(*data_key(&root, "user").unwrap(), *key);
        assert_eq!(
            before,
            stamp(),
            "reading must not rewrite ACL or change the file"
        );
        if Command::new("icacls.exe")
            .arg(&path)
            .args(["/setowner", "*S-1-5-32-544"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success()
        {
            assert_eq!(
                *data_key(&root, "user").unwrap(),
                *key,
                "Administrators ownership is safe with a private user/SYSTEM DACL"
            );
        } else {
            eprintln!("SKIP Administrators-owner subcase: requires an elevated Windows session");
        }
        assert!(Command::new("icacls.exe")
            .arg(&path)
            .args(["/grant", "*S-1-1-0:(R)"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success());
        assert!(data_key(&root, "user")
            .unwrap_err()
            .starts_with("VAULT_KEY_INSECURE"));
        fs::remove_dir_all(root).unwrap();
    }
}
