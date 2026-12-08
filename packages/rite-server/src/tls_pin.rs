//! TLS certificate pinning for the context multiplexer (ADR 0012 phase 4).
//!
//! The local server connects to a remote over TLS. A **real** cert validates via
//! webpki roots (nothing for the user to do). A **self-signed** cert is trusted
//! by TOFU: the fingerprint is pinned in the roster and later connects must
//! match it. Two verifiers:
//! - `PinnedVerifier` — the proxy: accept if the leaf SHA-256 matches the active
//!   pin, else fall back to webpki. (Unpinned self-signed → rejected.)
//! - `CaptureVerifier` — the probe only: accept anything, but record the leaf
//!   fingerprint + whether webpki would have accepted it, so the UI can show the
//!   fingerprint for out-of-band confirmation before pinning.

use std::sync::{Arc, Mutex};

use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::{ClientConfig, DigitallySignedStruct, Error, RootCertStore, SignatureScheme};
use rustls_pki_types::{CertificateDer, ServerName, UnixTime};
use sha2::{Digest, Sha256};

/// Lowercase hex SHA-256 of a DER certificate.
pub fn cert_fingerprint(cert: &CertificateDer<'_>) -> String {
    Sha256::digest(cert.as_ref())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The crypto provider of the server and of every TLS client here: ring. `main` installs
/// it as the process default; the clients below name it explicitly, because the unit tests
/// never install one.
///
/// rustls 0.23.48 deprecates ring's `default_provider` because ring has no post-quantum
/// key exchange; the provider it points to, aws-lc-rs, needs cmake and a C toolchain in
/// every build. Moving is a decision of its own, not a side effect of a patch bump, so
/// the deprecation is acknowledged here, in the one place that names the provider.
/// `the_provider_is_ring_with_its_exact_suites` pins what this returns.
#[allow(deprecated)]
pub fn provider() -> CryptoProvider {
    rustls::crypto::ring::default_provider()
}

fn webpki() -> Arc<WebPkiServerVerifier> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    WebPkiServerVerifier::builder_with_provider(Arc::new(roots), Arc::new(provider()))
        .build()
        .expect("build webpki verifier")
}

/// Proxy verifier: pin-match OR webpki.
#[derive(Debug)]
pub struct PinnedVerifier {
    pin: Arc<Mutex<Option<String>>>,
    webpki: Arc<WebPkiServerVerifier>,
}

impl PinnedVerifier {
    pub fn new(pin: Arc<Mutex<Option<String>>>) -> Arc<Self> {
        Arc::new(Self {
            pin,
            webpki: webpki(),
        })
    }
}

impl ServerCertVerifier for PinnedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        if let Some(pin) = self.pin.lock().unwrap().as_deref()
            && pin.eq_ignore_ascii_case(&cert_fingerprint(end_entity))
        {
            return Ok(ServerCertVerified::assertion());
        }
        self.webpki
            .verify_server_cert(end_entity, intermediates, server_name, ocsp, now)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.webpki.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.webpki.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.webpki.supported_verify_schemes()
    }
}

/// Probe verifier: accepts anything, records (fingerprint, webpki-trusted).
#[derive(Debug)]
pub struct CaptureVerifier {
    captured: Arc<Mutex<Option<(String, bool)>>>,
    webpki: Arc<WebPkiServerVerifier>,
}

impl CaptureVerifier {
    pub fn new(captured: Arc<Mutex<Option<(String, bool)>>>) -> Arc<Self> {
        Arc::new(Self {
            captured,
            webpki: webpki(),
        })
    }
}

impl ServerCertVerifier for CaptureVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let fp = cert_fingerprint(end_entity);
        let trusted = self
            .webpki
            .verify_server_cert(end_entity, intermediates, server_name, ocsp, now)
            .is_ok();
        *self.captured.lock().unwrap() = Some((fp, trusted));
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.webpki.supported_verify_schemes()
    }
}

/// Build a rustls `ClientConfig` with a custom cert verifier (explicit ring
/// provider, so it doesn't depend on a process-installed default).
pub fn client_config(verifier: Arc<dyn ServerCertVerifier>) -> ClientConfig {
    ClientConfig::builder_with_provider(Arc::new(provider()))
        .with_safe_default_protocol_versions()
        .expect("rustls protocol versions")
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn verify(v: &dyn ServerCertVerifier, cert: &CertificateDer<'_>) -> Result<(), Error> {
        let name = ServerName::try_from("example.com").unwrap();
        v.verify_server_cert(cert, &[], &name, &[], UnixTime::now())
            .map(|_| ())
    }

    /// What the provider offers, pinned to the letter: a rustls release that reshapes
    /// ring's defaults, or a move to another provider, changes this list and has to say so.
    ///
    /// It already caught one: 0.23.48 prefers secp384r1 for the key exchange, where 0.23.46
    /// offered X25519 first. The suites and the signature schemes did not move.
    #[test]
    fn the_provider_is_ring_with_its_exact_suites() {
        let p = provider();
        let suites: Vec<String> = p
            .cipher_suites
            .iter()
            .map(|s| format!("{:?}", s.suite()))
            .collect();
        assert_eq!(
            suites,
            [
                "TLS13_AES_256_GCM_SHA384",
                "TLS13_AES_128_GCM_SHA256",
                "TLS13_CHACHA20_POLY1305_SHA256",
                "TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384",
                "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256",
                "TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256",
                "TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384",
                "TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256",
                "TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256",
            ]
        );
        let groups: Vec<String> = p
            .kx_groups
            .iter()
            .map(|g| format!("{:?}", g.name()))
            .collect();
        assert_eq!(groups, ["secp384r1", "X25519", "secp256r1"]);
    }

    /// The signatures a pinned connection accepts from a server, in the provider's order.
    #[test]
    fn the_pinned_verifier_accepts_exactly_these_signature_schemes() {
        let schemes: Vec<String> = PinnedVerifier::new(Arc::new(Mutex::new(None)))
            .supported_verify_schemes()
            .iter()
            .map(|s| format!("{s:?}"))
            .collect();
        assert_eq!(
            schemes,
            [
                "ECDSA_NISTP384_SHA384",
                "ECDSA_NISTP256_SHA256",
                "ED25519",
                "RSA_PSS_SHA512",
                "RSA_PSS_SHA384",
                "RSA_PSS_SHA256",
                "RSA_PKCS1_SHA512",
                "RSA_PKCS1_SHA384",
                "RSA_PKCS1_SHA256",
            ]
        );
    }

    #[test]
    fn fingerprint_is_sha256_hex() {
        // Known vector: SHA-256 of the empty input.
        let empty = CertificateDer::from(Vec::new());
        assert_eq!(
            cert_fingerprint(&empty),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn matching_pin_is_accepted_without_webpki() {
        // Arbitrary (non-chaining) cert bytes: only the pin match can accept them.
        let cert = CertificateDer::from(b"not-a-real-cert".to_vec());
        let pin = Arc::new(Mutex::new(Some(cert_fingerprint(&cert))));
        let v = PinnedVerifier::new(pin);
        assert!(verify(v.as_ref(), &cert).is_ok());
    }

    #[test]
    fn wrong_or_absent_pin_falls_through_to_webpki() {
        let cert = CertificateDer::from(b"not-a-real-cert".to_vec());
        // Wrong pin → webpki rejects the self-signed/garbage cert.
        let wrong = Arc::new(Mutex::new(Some("00".repeat(32))));
        assert!(verify(PinnedVerifier::new(wrong).as_ref(), &cert).is_err());
        // No pin → same webpki rejection (unpinned self-signed is never trusted).
        let none = Arc::new(Mutex::new(None));
        assert!(verify(PinnedVerifier::new(none).as_ref(), &cert).is_err());
    }

    #[test]
    fn capture_records_fingerprint_and_untrusted() {
        let cert = CertificateDer::from(b"not-a-real-cert".to_vec());
        let captured = Arc::new(Mutex::new(None));
        let v = CaptureVerifier::new(captured.clone());
        assert!(verify(v.as_ref(), &cert).is_ok()); // probe accepts anything
        let (fp, trusted) = captured.lock().unwrap().clone().unwrap();
        assert_eq!(fp, cert_fingerprint(&cert));
        assert!(!trusted); // a garbage/self-signed cert is not webpki-trusted
    }
}
