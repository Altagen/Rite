//! RITE Cryptography Module
//!
//! Provides encryption and key derivation for secure credential storage.
//!
//! Security Stack:
//! - KDF: Argon2id, 64 MiB / t=3 / p=4 (RFC 9106's second option), key and verifier split
//! - Encryption: ChaCha20-Poly1305 (AEAD)
//! - File encryption: age (for sync/export)
//! - Per-user zero-knowledge vault (ADR 0011): AES-256-GCM, see [`vault`].

pub mod sealbox;
pub mod vault;

use anyhow::{Result, anyhow};
use argon2::{
    Algorithm, Argon2, Params, PasswordHash, PasswordVerifier, Version,
    password_hash::{PasswordHasher, SaltString},
};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD as B64};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

#[allow(deprecated)]
// chacha20poly1305 0.11 is the same RustCrypto generation aes-gcm 0.11 was: no `OsRng`
// re-export and no `generic_array`. Random material comes from the `Generate` trait — the
// system RNG, panicking if it fails, which is the contract `OsRng.fill_bytes` had — and a
// key or a nonce is built from its slice rather than wrapped in a `GenericArray`. The
// algorithm, the 12-byte nonce and the appended tag are untouched, so everything already
// sealed still opens: `collection_round_trip` and `e2e/collection-crypto-check.mjs` are
// what say so rather than this comment.
use chacha20poly1305::{
    ChaCha20Poly1305, Key, Nonce,
    aead::{Aead, Generate, KeyInit},
};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

/// The local vault's master key: what seals its connections, collection keys and documents.
///
/// Derived from the master password with Argon2id. What the vault stores to check that
/// password is a [`Verifier`], and a verifier never contains or determines this key: see
/// [`MasterKey::create`].
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct MasterKey {
    key: [u8; 32],
}

/// Argon2id cost of the local vault's KDF (RFC 9106's second recommended option).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KdfCost {
    /// Memory, in KiB.
    pub m_kib: u32,
    /// Passes.
    pub t: u32,
    /// Lanes.
    pub p: u32,
}

/// What a vault set up or re-keyed by this version uses: 64 MiB, 3 passes, 4 lanes.
pub const LOCAL_KDF: KdfCost = KdfCost {
    m_kib: 65536,
    t: 3,
    p: 4,
};

/// Opens a verifier string of the split format. Deliberately NOT a PHC string (those start
/// with `$`): Rite 0.3.2 and older hand the stored value to `PasswordHash::new`, which
/// refuses anything not starting with `$`, so an older Rite reports an unreadable hash
/// instead of a wrong password, and cannot reach a code path that writes to the vault.
const SPLIT_PREFIX: &str = "rite-kdf2";

/// What the vault stores to check its master password.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verifier {
    /// Rite 0.3.2 and older: the PHC string of `Argon2::default()` over the password and
    /// the vault's salt. Its hash bytes ARE the master key, so a copy of the vault opened
    /// the vault. Read only to migrate it on the next unlock.
    Legacy(String),
    /// The Argon2id output is 64 bytes: the first half is the master key, the second the
    /// verifier key, and only the SHA-256 of the verifier key is stored. The halves are
    /// independent outputs of the KDF, so the digest says nothing about the key.
    Split { cost: KdfCost, digest: [u8; 32] },
}

impl Verifier {
    /// Read a stored verifier. Anything this version does not know is an error rather than
    /// a wrong password, so a vault written by a newer Rite is never mistaken for a bad
    /// password, and nothing is written to it.
    pub fn parse(stored: &str) -> Result<Self> {
        if stored.starts_with("$argon2") {
            return Ok(Self::Legacy(stored.to_string()));
        }
        let unknown = || anyhow!("this vault was written by a newer Rite");
        let mut fields = stored.split('$');
        if fields.next() != Some(SPLIT_PREFIX) {
            return Err(unknown());
        }
        let (Some(params), Some(digest), None) = (fields.next(), fields.next(), fields.next())
        else {
            return Err(unknown());
        };
        let mut cost = KdfCost {
            m_kib: 0,
            t: 0,
            p: 0,
        };
        for pair in params.split(',') {
            let (name, value) = pair.split_once('=').ok_or_else(unknown)?;
            let value: u32 = value.parse().map_err(|_| unknown())?;
            match name {
                "m" => cost.m_kib = value,
                "t" => cost.t = value,
                "p" => cost.p = value,
                _ => return Err(unknown()),
            }
        }
        let digest: [u8; 32] = B64
            .decode(digest)
            .ok()
            .and_then(|d| d.try_into().ok())
            .ok_or_else(unknown)?;
        Ok(Self::Split { cost, digest })
    }

    /// The string kept in `master_password.hash`.
    pub fn encode(&self) -> String {
        match self {
            Self::Legacy(phc) => phc.clone(),
            Self::Split { cost, digest } => format!(
                "{SPLIT_PREFIX}$m={},t={},p={}${}",
                cost.m_kib,
                cost.t,
                cost.p,
                B64.encode(digest)
            ),
        }
    }

    /// Whether the vault still uses the 0.3.2 format and has to be re-keyed.
    pub fn is_legacy(&self) -> bool {
        matches!(self, Self::Legacy(_))
    }
}

/// Argon2id over `password` and `salt` at `cost`, 64 bytes out: (key, verifier key).
fn derive_split(password: &str, salt: &[u8], cost: KdfCost) -> Result<Zeroizing<[u8; 64]>> {
    let params = Params::new(cost.m_kib, cost.t, cost.p, Some(64))
        .map_err(|e| anyhow!("argon2 params: {e}"))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = Zeroizing::new([0u8; 64]);
    argon
        .hash_password_into(password.as_bytes(), salt, &mut out[..])
        .map_err(|e| anyhow!("Key derivation failed: {e}"))?;
    Ok(out)
}

fn verifier_digest(verifier_key: &[u8]) -> [u8; 32] {
    Sha256::digest(verifier_key).into()
}

impl MasterKey {
    /// A new key for `password`: a fresh salt, the key, and the verifier to store with it.
    pub fn create(password: &str) -> Result<(Self, Verifier, [u8; 16])> {
        let salt = generate_salt();
        let out = derive_split(password, &salt, LOCAL_KDF)?;
        let mut key = [0u8; 32];
        key.copy_from_slice(&out[..32]);
        let verifier = Verifier::Split {
            cost: LOCAL_KDF,
            digest: verifier_digest(&out[32..]),
        };
        Ok((Self { key }, verifier, salt))
    }

    /// The key `password` opens, or `None` when it is the wrong password.
    pub fn open(password: &str, verifier: &Verifier, salt: &[u8]) -> Result<Option<Self>> {
        match verifier {
            Verifier::Legacy(phc) => {
                let parsed =
                    PasswordHash::new(phc).map_err(|e| anyhow!("Invalid password hash: {e}"))?;
                if Argon2::default()
                    .verify_password(password.as_bytes(), &parsed)
                    .is_err()
                {
                    return Ok(None);
                }
                Self::derive_legacy(password, salt).map(Some)
            }
            Verifier::Split { cost, digest } => {
                let out = derive_split(password, salt, *cost)?;
                let found = verifier_digest(&out[32..]);
                if !bool::from(found.ct_eq(digest)) {
                    return Ok(None);
                }
                let mut key = [0u8; 32];
                key.copy_from_slice(&out[..32]);
                Ok(Some(Self { key }))
            }
        }
    }

    /// The key of a vault in the 0.3.2 format: the output of `Argon2::default()` (19 MiB,
    /// t=2, p=1) — the very bytes its stored PHC string carries. Only to open such a vault
    /// and re-key it; nothing new is ever sealed with a key from here.
    pub fn derive_legacy(password: &str, salt: &[u8]) -> Result<Self> {
        let argon2 = Argon2::default();
        let salt_string =
            SaltString::encode_b64(salt).map_err(|e| anyhow!("Invalid salt: {}", e))?;

        let hash = argon2
            .hash_password(password.as_bytes(), &salt_string)
            .map_err(|e| anyhow!("Key derivation failed: {}", e))?;

        let mut key = [0u8; 32];
        let hash_bytes = hash.hash.ok_or_else(|| anyhow!("No hash produced"))?;
        key.copy_from_slice(&hash_bytes.as_bytes()[..32]);

        Ok(Self { key })
    }

    /// The 0.3.2 verifier for `password` and `salt`, exactly as 0.3.2 stored it. Tests use
    /// it to build a vault in the old format; production code never writes one.
    pub fn legacy_verifier(password: &str, salt: &[u8]) -> Result<Verifier> {
        let salt_string = SaltString::encode_b64(salt).map_err(|e| anyhow!("Invalid salt: {e}"))?;
        let phc = Argon2::default()
            .hash_password(password.as_bytes(), &salt_string)
            .map_err(|e| anyhow!("Password hashing failed: {e}"))?
            .to_string();
        Ok(Verifier::Legacy(phc))
    }

    /// Get the raw key bytes (use with caution)
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.key
    }
}

/// Encrypted data container
#[derive(Serialize, Deserialize, Clone)]
pub struct EncryptedData {
    /// Ciphertext
    pub data: Vec<u8>,
    /// Nonce (96 bits for ChaCha20-Poly1305)
    pub nonce: [u8; 12],
    /// Salt for key derivation (if applicable)
    pub salt: Option<Vec<u8>>,
}

/// Encrypt data with ChaCha20-Poly1305
#[allow(deprecated)]
pub fn encrypt(key: &MasterKey, plaintext: &[u8]) -> Result<EncryptedData> {
    let cipher = ChaCha20Poly1305::new(Key::from_slice(key.as_bytes()));

    // Generate random nonce
    let nonce = Nonce::generate();
    let nonce_bytes: [u8; 12] = nonce.into();

    let ciphertext = cipher
        .encrypt(&nonce, plaintext)
        .map_err(|e| anyhow!("Encryption failed: {}", e))?;

    Ok(EncryptedData {
        data: ciphertext,
        nonce: nonce_bytes,
        salt: None,
    })
}

/// Decrypt data with ChaCha20-Poly1305
#[allow(deprecated)]
pub fn decrypt(key: &MasterKey, encrypted: &EncryptedData) -> Result<Vec<u8>> {
    let cipher = ChaCha20Poly1305::new(Key::from_slice(key.as_bytes()));

    let nonce = Nonce::from_slice(&encrypted.nonce);

    cipher
        .decrypt(nonce, encrypted.data.as_ref())
        .map_err(|e| anyhow!("Decryption failed: {}", e))
}

/// Generate a random salt for key derivation
pub fn generate_salt() -> [u8; 16] {
    <[u8; 16]>::generate()
}

/// Validate password strength
/// Returns (is_valid, score, feedback)
pub fn validate_password_strength(password: &str) -> (bool, u8, Vec<String>) {
    let mut score = 0u8;
    let mut feedback = Vec::new();

    // Length check
    if password.len() >= 12 {
        score += 2;
    } else {
        feedback.push(format!(
            "Password must be at least 12 characters (current: {})",
            password.len()
        ));
    }

    if password.len() >= 16 {
        score += 1;
    }

    // Complexity checks
    if password.chars().any(|c| c.is_lowercase()) {
        score += 1;
    } else {
        feedback.push("Add lowercase letters".to_string());
    }

    if password.chars().any(|c| c.is_uppercase()) {
        score += 1;
    } else {
        feedback.push("Add uppercase letters".to_string());
    }

    if password.chars().any(|c| c.is_numeric()) {
        score += 1;
    } else {
        feedback.push("Add numbers".to_string());
    }

    if password.chars().any(|c| !c.is_alphanumeric()) {
        score += 1;
    } else {
        feedback.push("Add special characters".to_string());
    }

    // Common patterns
    if password.to_lowercase().contains("password") || password.to_lowercase().contains("123456") {
        score = score.saturating_sub(3);
        feedback.push("Avoid common patterns".to_string());
    }

    let is_valid = password.len() >= 12;
    (is_valid, score, feedback)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_created_key_opens_with_its_password_only() {
        let (key, verifier, salt) = MasterKey::create("test-password-123").unwrap();
        let again = MasterKey::open("test-password-123", &verifier, &salt)
            .unwrap()
            .expect("the right password opens");
        assert_eq!(key.as_bytes(), again.as_bytes());
        assert!(
            MasterKey::open("test-password-124", &verifier, &salt)
                .unwrap()
                .is_none()
        );
    }

    /// The cost is pinned to literal numbers, and the key is recomputed here with an
    /// Argon2 built from those numbers: a change to `LOCAL_KDF` or to the way it is
    /// applied fails this rather than passing along with it.
    #[test]
    fn the_key_is_argon2id_64_mib_3_passes_4_lanes() {
        assert_eq!(
            LOCAL_KDF,
            KdfCost {
                m_kib: 64 * 1024,
                t: 3,
                p: 4
            }
        );
        let (key, verifier, salt) = MasterKey::create("pinned-cost").unwrap();
        assert!(verifier.encode().starts_with("rite-kdf2$m=65536,t=3,p=4$"));
        let argon = Argon2::new(
            Algorithm::Argon2id,
            Version::V0x13,
            Params::new(65536, 3, 4, Some(64)).unwrap(),
        );
        let mut out = [0u8; 64];
        argon
            .hash_password_into(b"pinned-cost", &salt, &mut out)
            .unwrap();
        assert_eq!(key.as_bytes(), &out[..32]);
        let Verifier::Split { digest, .. } = verifier else {
            panic!("a new vault uses the split format")
        };
        assert_eq!(digest, <[u8; 32]>::from(Sha256::digest(&out[32..])));
    }

    /// What 0.3.2 stored WAS the key; what is stored now is unrelated to it.
    #[test]
    fn the_stored_verifier_does_not_carry_the_key() {
        let salt = generate_salt();
        let legacy = MasterKey::legacy_verifier("pw-legacy", &salt).unwrap();
        let Verifier::Legacy(phc) = &legacy else {
            unreachable!()
        };
        let parsed = PasswordHash::new(phc).unwrap();
        let old_key = MasterKey::derive_legacy("pw-legacy", &salt).unwrap();
        assert_eq!(
            parsed.hash.unwrap().as_bytes(),
            old_key.as_bytes(),
            "the bug this format exists to fix"
        );

        let (key, verifier, _) = MasterKey::create("pw-legacy").unwrap();
        let Verifier::Split { digest, .. } = &verifier else {
            unreachable!()
        };
        assert_ne!(digest, key.as_bytes());
        assert_ne!(digest, &<[u8; 32]>::from(Sha256::digest(key.as_bytes())));
        let stored = verifier.encode();
        assert!(!stored.contains(&B64.encode(key.as_bytes())));
    }

    #[test]
    fn a_legacy_vault_opens_with_its_old_key() {
        let salt = generate_salt();
        let legacy = MasterKey::legacy_verifier("pw-legacy", &salt).unwrap();
        assert!(legacy.is_legacy());
        let reparsed = Verifier::parse(&legacy.encode()).unwrap();
        assert_eq!(reparsed, legacy);
        let key = MasterKey::open("pw-legacy", &reparsed, &salt)
            .unwrap()
            .unwrap();
        assert_eq!(
            key.as_bytes(),
            MasterKey::derive_legacy("pw-legacy", &salt)
                .unwrap()
                .as_bytes()
        );
        assert!(
            MasterKey::open("pw-wrong", &reparsed, &salt)
                .unwrap()
                .is_none()
        );
    }

    /// 0.3.2 reads the stored value with `PasswordHash::new` and errors out when that fails:
    /// the new format must fail there, so an older Rite never treats it as a wrong password.
    #[test]
    fn an_older_rite_cannot_parse_the_new_format() {
        let (_, verifier, _) = MasterKey::create("pw").unwrap();
        let stored = verifier.encode();
        assert!(PasswordHash::new(&stored).is_err());
        assert_eq!(Verifier::parse(&stored).unwrap(), verifier);
        assert!(!Verifier::parse(&stored).unwrap().is_legacy());
    }

    #[test]
    fn an_unknown_format_is_refused_not_a_wrong_password() {
        for stored in [
            "rite-kdf3$m=65536,t=3,p=4$AAAA",
            "rite-kdf2$m=65536,t=3$",
            "rite-kdf2$m=65536,t=3,p=4,x=1$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "",
        ] {
            let err = Verifier::parse(stored).unwrap_err().to_string();
            assert!(err.contains("newer Rite"), "{stored}: {err}");
        }
    }

    #[test]
    fn test_encryption_decryption() {
        let (key, _, _) = MasterKey::create("strong-password-456").unwrap();

        let plaintext = b"Hello, RITE!";
        let encrypted = encrypt(&key, plaintext).unwrap();
        let decrypted = decrypt(&key, &encrypted).unwrap();

        assert_eq!(plaintext, decrypted.as_slice());
    }

    #[test]
    fn test_password_strength() {
        let (valid, score, _) = validate_password_strength("weak");
        assert!(!valid);
        assert!(score < 4);

        let (valid, score, _) = validate_password_strength("StrongP@ssw0rd123");
        assert!(valid);
        assert!(score >= 6);
    }
}
