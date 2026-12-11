//! RUSTSEC-2026-0662: `p521` 0.14.0 with `ecdsa` 0.17.0 derived the RFC 6979 nonce of a
//! prehash of 66 bytes or more from the wrong bytes, so two chosen prehashes could share
//! a nonce and give the private key away.
//!
//! Rite signs with P-521 through russh, on a 64-byte SHA-512 digest, which the advisory
//! leaves safe. The test still pins the patched signer: a fixed key signs fixed prehashes
//! and the signatures must be these exact bytes. The vulnerable releases sign the 66-byte
//! prehash differently, so a lockfile that slips back to them fails here.

use p521::ecdsa::signature::hazmat::{PrehashSigner, PrehashVerifier};
use p521::ecdsa::{Signature, SigningKey};

fn key() -> SigningKey {
    let mut secret = [0u8; 66];
    secret[65] = 7;
    secret[40] = 0x5a;
    SigningKey::from_slice(&secret).expect("a valid P-521 scalar")
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn a_long_prehash_signs_as_the_patched_release_does() {
    let prehash = [0xabu8; 66];
    let sig: Signature = key().sign_prehash(&prehash).expect("signs");
    key()
        .verifying_key()
        .verify_prehash(&prehash, &sig)
        .expect("verifies");
    assert_eq!(
        hex(&sig.to_bytes()),
        "00ead646ba52dd08237994e33162fd5aeae506f338186c7ba908407e45b72c7d69357dbc89f4e90f4128682348d3bb87226ac83d0acb93e117024d425f9106a3692f01bfde81116658fc3d98ce8778ffca36021c44041a7f0939c950438ba0f5a2018442c5f621439f577918e937ed3011a29044eca245ed11c943312c80c5fa1cf4a913"
    );
}

#[test]
fn a_sha512_sized_prehash_is_unchanged() {
    let prehash = [0xabu8; 64];
    let sig: Signature = key().sign_prehash(&prehash).expect("signs");
    assert_eq!(
        hex(&sig.to_bytes()),
        "00177ef035fe6b5e1d649519c6d63cb65ef66e4c311898876dc7f0e27e3dba8e69865ab0d7344d978dd89005845daa5e9d7a164a7291b456b04142e73969ae168992016a33a8cc133d1122a3498343794fa836cb1402293af7c7c7064942d8c088d5c6f5c7211afcfb6574f2037246145278cf727f345c99e03d461d1adf059e1858c6a7"
    );
}
