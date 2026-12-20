//! IANA timezone lookup without a chrono dependency: reads the system
//! zoneinfo database (TZDIR or /usr/share/zoneinfo), TZif v1-v4.
//! Node uses Intl.DateTimeFormat — case-insensitive zone names and
//! fixed-offset zones ("+05:30") are accepted there, so both are here.
//! Unknown/invalid zone -> None, exactly Node's catch -> undefined.
//! Delta: if the deployment image has no zoneinfo, every zone is
//! unknown (openNow stays null, risk hour unknown) — fail-safe, never
//! guessed. POSIX TZ footer rules past the last transition (~2037)
//! are not evaluated; the last ttinfo wins there.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::OnceLock;

fn zoneinfo_dir() -> PathBuf {
    std::env::var("TZDIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/usr/share/zoneinfo"))
}

/// lowercase name -> file path, built once by walking zoneinfo.
fn index() -> &'static HashMap<String, PathBuf> {
    static INDEX: OnceLock<HashMap<String, PathBuf>> = OnceLock::new();
    INDEX.get_or_init(|| {
        let mut map = HashMap::new();
        let root = zoneinfo_dir();
        let mut stack = vec![root.clone()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(ft) = entry.file_type() else { continue };
                if ft.is_dir() {
                    // posix/ and right/ duplicate the tree; skip.
                    let name = entry.file_name();
                    if name != "posix" && name != "right" {
                        stack.push(path);
                    }
                } else if let Ok(rel) = path.strip_prefix(&root) {
                    let key = rel.to_string_lossy().replace('\\', "/").to_lowercase();
                    map.entry(key).or_insert(path);
                }
            }
        }
        map
    })
}

/// Fixed-offset zone "+05:30" / "-05" / "+05:30:15" (Intl grammar).
fn parse_offset_zone(name: &str) -> Option<i64> {
    let b = name.as_bytes();
    if b.len() < 3 || (b[0] != b'+' && b[0] != b'-') {
        return None;
    }
    let sign = if b[0] == b'-' { -1 } else { 1 };
    let rest = &name[1..];
    let parts: Vec<&str> = rest.split(':').collect();
    if parts.len() > 3 {
        return None;
    }
    let mut vals = [0i64; 3];
    for (i, p) in parts.iter().enumerate() {
        if p.len() != 2 || !p.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        vals[i] = p.parse().ok()?;
    }
    if vals[0] > 23 || vals[1] > 59 || vals[2] > 59 {
        return None;
    }
    Some(sign * (vals[0] * 3600 + vals[1] * 60 + vals[2]))
}

struct TtInfo {
    gmtoff: i64,
    isdst: bool,
}

fn be32(b: &[u8], off: usize) -> Option<i64> {
    let s = b.get(off..off + 4)?;
    Some(i32::from_be_bytes([s[0], s[1], s[2], s[3]]) as i64)
}
fn be64(b: &[u8], off: usize) -> Option<i64> {
    let s = b.get(off..off + 8)?;
    Some(i64::from_be_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]))
}

/// UTC offset (seconds) of `zone` at `unix_sec`, or None if the zone
/// is not a valid IANA name / offset (Node: Intl throws -> undefined).
pub fn utc_offset_sec(zone: &str, unix_sec: i64) -> Option<i64> {
    if zone.is_empty() || zone.len() > 64 {
        return None;
    }
    if let Some(off) = parse_offset_zone(zone) {
        return Some(off);
    }
    // Node rejects path-ish names; the index lookup alone would too,
    // but never let a name escape the zoneinfo root.
    if zone.contains("..") || zone.starts_with('/') || zone.contains('\\') {
        return None;
    }
    let path = index().get(&zone.to_lowercase())?;
    let data = std::fs::read(path).ok()?;
    tzif_offset(&data, unix_sec)
}

fn tzif_offset(data: &[u8], unix_sec: i64) -> Option<i64> {
    if data.len() < 44 || &data[0..4] != b"TZif" {
        return None;
    }
    let version = data[4];
    let counts = |b: &[u8]| -> Option<[usize; 6]> {
        // isutcnt, isstdcnt, leapcnt, timecnt, typecnt, charcnt
        let mut c = [0usize; 6];
        for (i, v) in c.iter_mut().enumerate() {
            *v = be32(b, 20 + i * 4)? as usize;
        }
        Some(c)
    };
    let block_len = |c: &[usize; 6], wide: bool| -> usize {
        let tsz = if wide { 8 } else { 4 };
        c[3] * tsz + c[3] + c[4] * 6 + c[5] + c[2] * (tsz + 4) + c[1] + c[0]
    };
    let c1 = counts(data)?;
    let (body, wide, c) = if version >= b'2' {
        let off = 44 + block_len(&c1, false);
        let hdr = data.get(off..off + 44)?;
        if &hdr[0..4] != b"TZif" {
            return None;
        }
        (data.get(off + 44..)?, true, counts(hdr)?)
    } else {
        (data.get(44..)?, false, c1)
    };
    let (timecnt, typecnt) = (c[3], c[4]);
    if typecnt == 0 {
        return None;
    }
    let tsz = if wide { 8 } else { 4 };
    let types_off = timecnt * tsz + timecnt;
    let mut types = Vec::with_capacity(typecnt);
    for i in 0..typecnt {
        let off = types_off + i * 6;
        types.push(TtInfo {
            gmtoff: be32(body, off)?,
            isdst: *body.get(off + 4)? != 0,
        });
    }
    let transition = |i: usize| -> Option<i64> {
        if wide {
            be64(body, i * 8)
        } else {
            be32(body, i * 4)
        }
    };
    // Last transition at or before unix_sec decides.
    let mut chosen: Option<usize> = None;
    for i in 0..timecnt {
        if transition(i)? <= unix_sec {
            chosen = Some(*body.get(timecnt * tsz + i)? as usize);
        } else {
            break;
        }
    }
    match chosen {
        Some(idx) => types.get(idx).map(|t| t.gmtoff),
        // Before the first transition: first standard-time type
        // (tzcode heuristic; ICU uses LMT — pre-1900 edge only).
        None => types
            .iter()
            .find(|t| !t.isdst)
            .or_else(|| types.first())
            .map(|t| t.gmtoff),
    }
}

/// Node parseTimeZone: valid IANA name (<=64 chars) or undefined.
pub fn valid_zone(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && utc_offset_sec(name, crate::time::now_unix_ms() / 1000).is_some()
}

/// Local (weekday 0=Sun, minutes since midnight) in `zone` at now_ms.
/// Node zonedDayMinutes; None on invalid zone.
pub fn zoned_day_minutes(now_ms: i64, zone: &str) -> Option<(usize, i64)> {
    let off = utc_offset_sec(zone, now_ms.div_euclid(1000))?;
    let local_ms = now_ms + off * 1000;
    let days = local_ms.div_euclid(86_400_000);
    let day_ms = local_ms.rem_euclid(86_400_000);
    // 1970-01-01 was a Thursday (4).
    let weekday = (days + 4).rem_euclid(7) as usize;
    Some((weekday, day_ms / 60_000))
}

/// Local hour 0-23 in `zone` at now_ms (riskScore localHourOf).
pub fn zoned_hour(now_ms: i64, zone: &str) -> Option<i64> {
    zoned_day_minutes(now_ms, zone).map(|(_, mins)| mins / 60)
}
