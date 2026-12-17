//! Which address a request came from, and when a header may say so (ADR 0026).
//!
//! The socket's peer is the only address nobody can forge. Behind a reverse proxy it is the
//! proxy's, and the client's arrives in `X-Forwarded-For` — a header the client writes too.
//! Reading that header unconditionally lets a request name any address it likes, so a
//! counter keyed on it gives every forged request a fresh budget: worse than no counter,
//! because it looks like one.
//!
//! So the header is read only when the peer is a proxy the operator declared in
//! `trusted_proxies` (ADR 0020), and then from the right: each trusted proxy appends the
//! address it received the request from, so the right-most hop that is NOT a trusted proxy
//! is the first one nobody on the operator's side vouches for — the client. Everything to
//! its left was written by that client and is ignored.
//!
//! Nothing declared trusts nothing: the key is the socket peer, which behind an undeclared
//! proxy is the proxy itself. That is one bucket for every client — the honest default
//! ADR 0026 chose over a guess about which header to believe.

use std::net::IpAddr;

use anyhow::{Result, bail};
use axum::http::HeaderMap;
use serde_json::Value;

/// One declared range: an address and how many of its leading bits must match.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Range {
    addr: IpAddr,
    prefix: u8,
}

impl Range {
    /// `10.0.0.0/8`, `fd00::/8`, or a single address (`127.0.0.1`, `::1`).
    fn parse(text: &str) -> Result<Self> {
        let text = text.trim();
        let (addr, prefix) = match text.split_once('/') {
            Some((a, p)) => (a, Some(p)),
            None => (text, None),
        };
        let Ok(written) = addr.parse::<IpAddr>() else {
            bail!("`{text}` is not an address or a range (e.g. 10.0.0.0/8, 127.0.0.1)");
        };
        let addr = written.to_canonical();
        // An IPv4-mapped IPv6 range (`::ffff:10.0.0.0/104`) is matched as the IPv4 range it
        // maps, so its prefix counts from the 96 bits of the mapping. It used to be checked
        // against 32 and refused with "0 to 32", a range no such prefix can be written in.
        let mapped = written.is_ipv6() && addr.is_ipv4();
        let (min, max) = if mapped {
            (96, 128)
        } else if addr.is_ipv4() {
            (0, 32)
        } else {
            (0, 128)
        };
        let prefix = match prefix {
            None => max,
            Some(p) => match p.parse::<u8>() {
                Ok(n) if (min..=max).contains(&n) => n,
                _ if mapped => {
                    bail!("`{text}`: an IPv4-mapped range takes a prefix of 96 to 128")
                }
                _ => bail!("`{text}`: the prefix must be 0 to {max}"),
            },
        };
        let prefix = if mapped { prefix - 96 } else { prefix };
        Ok(Self { addr, prefix })
    }

    fn contains(&self, ip: IpAddr) -> bool {
        match (self.addr, ip.to_canonical()) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let mask = u32::MAX
                    .checked_shl(32 - u32::from(self.prefix))
                    .unwrap_or(0);
                u32::from(net) & mask == u32::from(ip) & mask
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                let mask = u128::MAX
                    .checked_shl(128 - u32::from(self.prefix))
                    .unwrap_or(0);
                u128::from(net) & mask == u128::from(ip) & mask
            }
            _ => false,
        }
    }
}

/// The proxies whose `X-Forwarded-For` this instance believes. Empty unless declared.
#[derive(Clone, Debug, Default)]
pub(crate) struct TrustedProxies(Vec<Range>);

impl TrustedProxies {
    /// Parse the declared list. Called by the configuration loader, so a typo stops the
    /// server at start-up instead of quietly trusting nothing — or everything.
    pub(crate) fn parse(entries: &[String]) -> Result<Self> {
        entries
            .iter()
            .map(|e| Range::parse(e))
            .collect::<Result<Vec<_>>>()
            .map(Self)
    }

    /// The validated value from the configuration, as the loader stored it: a list of
    /// strings. Absent, or (impossible after validation) malformed, trusts nothing.
    pub(crate) fn from_config(value: Option<&Value>) -> Self {
        let entries: Vec<String> = value
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        Self::parse(&entries).unwrap_or_default()
    }

    fn trusts(&self, ip: IpAddr) -> bool {
        self.0.iter().any(|r| r.contains(ip))
    }

    /// The client's address: the socket peer, unless the peer is a trusted proxy — then
    /// the right-most `X-Forwarded-For` hop that is not one. `None` only when the
    /// connection carried no peer address at all (an in-process call, never a socket).
    pub(crate) fn client_ip(&self, peer: Option<IpAddr>, headers: &HeaderMap) -> Option<IpAddr> {
        let peer = peer?.to_canonical();
        if !self.trusts(peer) {
            return Some(peer);
        }
        // Every X-Forwarded-For line, in order, as one list: a proxy may add its own line
        // rather than extend the last one.
        let hops: Vec<&str> = headers
            .get_all("x-forwarded-for")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .collect();
        let mut nearest = peer;
        for hop in hops.iter().rev() {
            // A hop that is not an address cannot be attributed: stop at the last one that
            // was, which a trusted proxy vouched for. Skipping it instead would let the
            // client hide behind garbage and be keyed on whatever it wrote further left.
            let Ok(ip) = hop.parse::<IpAddr>() else {
                return Some(nearest);
            };
            let ip = ip.to_canonical();
            if !self.trusts(ip) {
                return Some(ip);
            }
            nearest = ip;
        }
        // No header, or every hop is a trusted proxy: the furthest one is all there is.
        Some(nearest)
    }

    /// A rate-limit key for a request: the client's network ([`rate_key`]), or one shared
    /// bucket when there is no address to go on.
    pub(crate) fn client_key(&self, peer: Option<IpAddr>, headers: &HeaderMap) -> String {
        self.client_ip(peer, headers)
            .map(rate_key)
            .unwrap_or_else(|| "global".to_string())
    }
}

/// The unit a rate limit counts: an IPv4 address, or an IPv6 /64.
///
/// One IPv6 subscriber is routinely handed a whole /64, so keyed on the full address every
/// request could come from a fresh one and never meet the cap.
pub(crate) fn rate_key(ip: IpAddr) -> String {
    match ip.to_canonical() {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            let net = u128::from(v6) & (u128::MAX << 64);
            format!("{}/64", std::net::Ipv6Addr::from(net))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn xff(values: &[&str]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for v in values {
            h.append("x-forwarded-for", v.parse().unwrap());
        }
        h
    }

    fn ip(s: &str) -> Option<IpAddr> {
        Some(s.parse().unwrap())
    }

    fn proxies(list: &[&str]) -> TrustedProxies {
        TrustedProxies::parse(&list.iter().map(|s| s.to_string()).collect::<Vec<_>>()).unwrap()
    }

    #[test]
    fn nothing_declared_keys_on_the_peer_whatever_the_header_says() {
        let none = TrustedProxies::default();
        for forged in ["1.1.1.1", "1.1.1.2", "203.0.113.7, 10.0.0.1"] {
            assert_eq!(
                none.client_ip(ip("198.51.100.4"), &xff(&[forged])),
                ip("198.51.100.4"),
                "a forged {forged} must not move the key"
            );
        }
    }

    #[test]
    fn a_peer_that_is_not_a_declared_proxy_is_the_client() {
        let p = proxies(&["10.0.0.0/8"]);
        assert_eq!(
            p.client_ip(ip("198.51.100.4"), &xff(&["1.1.1.1"])),
            ip("198.51.100.4")
        );
    }

    #[test]
    fn behind_a_declared_proxy_the_right_most_untrusted_hop_is_the_client() {
        let p = proxies(&["10.0.0.0/8", "127.0.0.1"]);
        // The client wrote 1.1.1.1 itself; the proxy appended what it actually saw.
        assert_eq!(
            p.client_ip(ip("10.0.0.2"), &xff(&["1.1.1.1, 203.0.113.7"])),
            ip("203.0.113.7")
        );
        // Two proxies in line, each appending: the second one's entry is skipped.
        assert_eq!(
            p.client_ip(ip("127.0.0.1"), &xff(&["1.1.1.1, 203.0.113.7, 10.0.0.2"])),
            ip("203.0.113.7")
        );
        // A proxy that adds its own line instead of extending the last one.
        assert_eq!(
            p.client_ip(ip("10.0.0.2"), &xff(&["1.1.1.1", "203.0.113.7"])),
            ip("203.0.113.7")
        );
    }

    #[test]
    fn behind_a_declared_proxy_with_no_header_the_proxy_is_all_there_is() {
        let p = proxies(&["10.0.0.0/8"]);
        assert_eq!(
            p.client_ip(ip("10.0.0.2"), &HeaderMap::new()),
            ip("10.0.0.2")
        );
        // Every hop trusted: the furthest one.
        assert_eq!(
            p.client_ip(ip("10.0.0.2"), &xff(&["10.1.1.1, 10.0.0.3"])),
            ip("10.1.1.1")
        );
    }

    #[test]
    fn a_hop_that_is_not_an_address_stops_the_walk() {
        let p = proxies(&["10.0.0.0/8"]);
        assert_eq!(
            p.client_ip(ip("10.0.0.2"), &xff(&["1.1.1.1, garbage"])),
            ip("10.0.0.2")
        );
    }

    #[test]
    fn a_mapped_ipv6_peer_is_its_ipv4_address() {
        let p = proxies(&["127.0.0.1"]);
        assert_eq!(
            p.client_ip(ip("::ffff:127.0.0.1"), &xff(&["203.0.113.7"])),
            ip("203.0.113.7")
        );
    }

    #[test]
    fn ranges_match_on_their_prefix_only() {
        let p = proxies(&["192.168.0.0/16", "fd00::/8"]);
        assert!(p.trusts("192.168.44.1".parse().unwrap()));
        assert!(!p.trusts("192.169.0.1".parse().unwrap()));
        assert!(p.trusts("fd12::1".parse().unwrap()));
        assert!(!p.trusts("fe80::1".parse().unwrap()));
        assert!(proxies(&["0.0.0.0/0"]).trusts("8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn a_malformed_entry_is_refused_by_name() {
        for bad in ["10.0.0.0/33", "not-an-ip", "10.0.0.0/x", "::/129", ""] {
            let err = TrustedProxies::parse(&[bad.to_string()]).unwrap_err();
            assert!(err.to_string().contains(bad.trim()), "{bad}: {err}");
        }
    }

    #[test]
    fn an_ipv6_client_is_counted_by_its_64() {
        let none = TrustedProxies::default();
        let key = |a: &str| none.client_key(ip(a), &HeaderMap::new());
        assert_eq!(key("2001:db8:1:2::1"), "2001:db8:1:2::/64");
        assert_eq!(key("2001:db8:1:2:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
        assert_ne!(key("2001:db8:1:3::1"), key("2001:db8:1:2::1"));
        assert_eq!(key("198.51.100.4"), "198.51.100.4");
        assert_ne!(
            key("198.51.100.5"),
            key("198.51.100.4"),
            "IPv4 is per address"
        );
        assert_eq!(key("::ffff:198.51.100.4"), "198.51.100.4");
    }

    #[test]
    fn a_mapped_ipv6_range_is_its_ipv4_range() {
        let p = proxies(&["::ffff:10.0.0.0/104"]);
        assert!(p.trusts("10.9.9.9".parse().unwrap()));
        assert!(!p.trusts("11.0.0.1".parse().unwrap()));
        assert!(proxies(&["::ffff:127.0.0.1"]).trusts("127.0.0.1".parse().unwrap()));
        let err = TrustedProxies::parse(&["::ffff:10.0.0.0/8".to_string()])
            .unwrap_err()
            .to_string();
        assert!(err.contains("96 to 128"), "{err}");
    }

    #[test]
    fn no_peer_is_one_shared_bucket() {
        assert_eq!(
            TrustedProxies::default().client_key(None, &HeaderMap::new()),
            "global"
        );
    }
}
