//! Port of Backend/services/strikes.js — abuse strikes + daily caps.
//! Per-instance memory only (same caveat as Node). NOTE the shared
//! dailyHits map: SOS and battery caps key on the same `user:<id>`
//! actor, so hits count toward BOTH caps — preserved bug-for-bug.

use std::collections::HashMap;
use std::sync::Mutex;

pub const STRIKE_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
pub const STRIKE_LIMIT: usize = 3;
pub const BLOCK_MS: i64 = 60 * 60 * 1000;
pub const DAY_MS: i64 = 24 * 60 * 60 * 1000;
pub const DAILY_SOS_CAP: usize = 50;
pub const DAILY_BATTERY_CAP: usize = 10;

struct Store {
    strikes: HashMap<String, Vec<(String, i64)>>,
    daily_hits: HashMap<String, Vec<i64>>,
}

static STORE: Mutex<Option<Store>> = Mutex::new(None);

fn with_store<T>(f: impl FnOnce(&mut Store) -> T) -> T {
    let mut guard = STORE.lock().unwrap();
    let store = guard.get_or_insert_with(|| Store {
        strikes: HashMap::new(),
        daily_hits: HashMap::new(),
    });
    f(store)
}

fn prune(store: &mut Store, actor: &str, now_ms: i64) -> Vec<(String, i64)> {
    let kept: Vec<(String, i64)> = store
        .strikes
        .get(actor)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|(_, at)| *at > now_ms - STRIKE_WINDOW_MS)
        .collect();
    if kept.is_empty() {
        store.strikes.remove(actor);
    } else {
        store.strikes.insert(actor.to_string(), kept.clone());
    }
    kept
}

pub fn record_strike(actor: &str, reason: &str) -> usize {
    record_strike_at(actor, reason, crate::time::now_unix_ms())
}

pub fn record_strike_at(actor: &str, reason: &str, now_ms: i64) -> usize {
    if actor.is_empty() {
        return 0;
    }
    with_store(|store| {
        let mut list = prune(store, actor, now_ms);
        list.push((reason.to_string(), now_ms));
        let n = list.len();
        store.strikes.insert(actor.to_string(), list);
        n
    })
}

pub fn strike_count_at(actor: &str, now_ms: i64) -> usize {
    if actor.is_empty() {
        return 0;
    }
    with_store(|store| prune(store, actor, now_ms).len())
}

pub fn blocked_until_ms_at(actor: &str, now_ms: i64) -> i64 {
    if actor.is_empty() {
        return 0;
    }
    with_store(|store| {
        let list = prune(store, actor, now_ms);
        if list.len() < STRIKE_LIMIT {
            0
        } else {
            list[list.len() - 1].1 + BLOCK_MS
        }
    })
}

pub fn is_blocked(actor: &str) -> bool {
    is_blocked_at(actor, crate::time::now_unix_ms())
}

pub fn is_blocked_at(actor: &str, now_ms: i64) -> bool {
    blocked_until_ms_at(actor, now_ms) > now_ms
}

pub struct DailyCap {
    pub allowed: bool,
    pub used: usize,
}

pub fn check_daily_cap(actor: &str, limit: usize) -> DailyCap {
    check_daily_cap_at(actor, limit, crate::time::now_unix_ms(), DAY_MS)
}

pub fn check_daily_cap_at(actor: &str, limit: usize, now_ms: i64, window_ms: i64) -> DailyCap {
    if actor.is_empty() {
        return DailyCap { allowed: true, used: 0 };
    }
    with_store(|store| {
        let mut kept: Vec<i64> = store
            .daily_hits
            .get(actor)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|t| *t > now_ms - window_ms)
            .collect();
        if kept.len() >= limit {
            let used = kept.len();
            store.daily_hits.insert(actor.to_string(), kept);
            return DailyCap { allowed: false, used };
        }
        kept.push(now_ms);
        let used = kept.len();
        store.daily_hits.insert(actor.to_string(), kept);
        DailyCap { allowed: true, used }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strikes_block_after_three_for_an_hour() {
        let actor = "ip:test-strikes-1";
        let t0 = 1_700_000_000_000;
        assert!(!is_blocked_at(actor, t0));
        record_strike_at(actor, "x", t0);
        record_strike_at(actor, "x", t0 + 1);
        assert!(!is_blocked_at(actor, t0 + 2));
        record_strike_at(actor, "x", t0 + 3);
        assert!(is_blocked_at(actor, t0 + 4));
        assert!(!is_blocked_at(actor, t0 + 3 + BLOCK_MS + 1));
        // Window prune: strikes older than 24h fall off.
        assert_eq!(strike_count_at(actor, t0 + STRIKE_WINDOW_MS + 10), 0);
    }

    #[test]
    fn daily_cap_counts_then_refuses() {
        let actor = "user:test-cap-1";
        let t0 = 1_700_000_000_000;
        assert!(check_daily_cap_at(actor, 2, t0, DAY_MS).allowed);
        assert!(check_daily_cap_at(actor, 2, t0 + 1, DAY_MS).allowed);
        let third = check_daily_cap_at(actor, 2, t0 + 2, DAY_MS);
        assert!(!third.allowed && third.used == 2);
        // Next day window slides open.
        assert!(check_daily_cap_at(actor, 2, t0 + DAY_MS + 3, DAY_MS).allowed);
    }
}
