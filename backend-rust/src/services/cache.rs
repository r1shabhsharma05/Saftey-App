//! In-memory grid cache with Node's exact semantics (services/
//! safePlaces.js, placesPrediction.js, route.js): insertion order is
//! recency — a hit re-inserts its entry (same ts, newest slot), a set
//! evicts oldest-first past the 1,000-cell cap. TTL is checked by the
//! caller against the stored ts; expired entries stay until evicted
//! (safePlaces serves them stale for up to 1 h).
//!
//! DELTA (flagged, not faked): Node's second tier is shared Upstash
//! Redis (cacheGet/cacheSet, 300 s TTL, keys `safe-places:<cell>`,
//! `safe-places-predict:<cell>`, `route:<cell>`). The scaffold has no
//! Redis client and the system unit owns it, so only the memory tier
//! is ported here. Observable effect: a second instance re-fetches
//! instead of reusing a sibling's cell; response shapes are unchanged
//! except X-SafePlaces-Cache never reports "upstash".

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub struct LruCache<V> {
    cap: usize,
    inner: Mutex<VecDeque<(String, Instant, V)>>,
}

impl<V: Clone> LruCache<V> {
    pub const fn new(cap: usize) -> Self {
        Self { cap, inner: Mutex::new(VecDeque::new()) }
    }

    /// Raw entry (value + age) without recency refresh — safePlaces
    /// needs the possibly-stale hit even when it will re-fetch.
    pub fn peek(&self, key: &str) -> Option<(V, Duration)> {
        let map = self.inner.lock().unwrap();
        map.iter()
            .find(|(k, _, _)| k == key)
            .map(|(_, ts, v)| (v.clone(), ts.elapsed()))
    }

    /// Fresh hit (age < ttl) with recency refresh, Node read*Cache.
    pub fn get_fresh(&self, key: &str, ttl: Duration) -> Option<V> {
        let mut map = self.inner.lock().unwrap();
        let pos = map.iter().position(|(k, _, _)| k == key)?;
        if map[pos].1.elapsed() >= ttl {
            return None;
        }
        let entry = map.remove(pos).unwrap();
        let value = entry.2.clone();
        map.push_back(entry); // same ts, newest slot
        Some(value)
    }

    /// Refresh recency of an existing entry (safePlaces memory hit).
    pub fn touch(&self, key: &str) {
        let mut map = self.inner.lock().unwrap();
        if let Some(pos) = map.iter().position(|(k, _, _)| k == key) {
            let entry = map.remove(pos).unwrap();
            map.push_back(entry);
        }
    }

    pub fn set(&self, key: String, value: V) {
        let mut map = self.inner.lock().unwrap();
        if let Some(pos) = map.iter().position(|(k, _, _)| *k == key) {
            map.remove(pos);
        }
        map.push_back((key, Instant::now(), value));
        while map.len() > self.cap {
            map.pop_front();
        }
    }

    pub fn len(&self) -> usize {
        self.inner.lock().unwrap().len()
    }

    pub fn clear(&self) {
        self.inner.lock().unwrap().clear();
    }
}
