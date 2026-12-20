//! Port of Backend/services/battery.js.

use serde_json::Value;

use super::battery_thresholds::{FINAL, LOW, REARM};
use super::sos::contacts_section;
use super::validate::{js_num, js_time_date};

pub const LOW_BATTERY_THRESHOLD: f64 = LOW;
pub const FINAL_BATTERY_THRESHOLD: f64 = FINAL;
pub const REARM_LEVEL: f64 = REARM;

/// Pure firing decision (app-side logic mirrored server-side).
/// charging: Some(true)=plugged in, Some(false)=discharging,
/// None=unknown (never blocks).
pub fn decide_battery_alert(
    level: Option<f64>,
    charging: Option<bool>,
    alert_active: bool,
    low_sent: bool,
    final_sent: bool,
) -> Option<&'static str> {
    let level = level.filter(|l| l.is_finite() && (0.0..=100.0).contains(l))?;
    if charging == Some(true) {
        return None;
    }
    if alert_active {
        return if level <= FINAL_BATTERY_THRESHOLD && !final_sent {
            Some("final")
        } else {
            None
        };
    }
    if level <= LOW_BATTERY_THRESHOLD && !low_sent {
        Some("low")
    } else {
        None
    }
}

pub fn is_battery_level_in_band(kind: &str, level: f64) -> bool {
    if !level.is_finite() || !(0.0..=100.0).contains(&level) {
        return false;
    }
    match kind {
        "low" => level <= LOW_BATTERY_THRESHOLD,
        "final" => level <= FINAL_BATTERY_THRESHOLD,
        _ => false,
    }
}

pub struct BatteryMessage<'a> {
    pub kind: &'a str,
    pub name: &'a str,
    pub phone: &'a str,
    pub battery: f64,
    pub lat: f64,
    pub lng: f64,
    pub contacts: &'a [Value],
    pub view_url: &'a str,
    pub when_ms: i64,
}

pub fn build_battery_message(m: &BatteryMessage) -> String {
    let (time, date) = js_time_date(m.when_ms);
    let battery = js_num(m.battery);
    let coords = format!("{},{}", js_num(m.lat), js_num(m.lng));
    if m.kind == "final" {
        let view = if m.view_url.is_empty() {
            String::new()
        } else {
            format!("\n\n🔗 LIVE ALERT PAGE (no app needed — live location in your browser):\n{}", m.view_url)
        };
        return format!(
            "🔋 FINAL LOCATION — BATTERY CRITICAL 🔋\n\nName: {}\nPhone: {}\n\n⚠️ An SOS alert is ACTIVE and my phone battery is at {}% — the phone may die at any moment. This is my final location:\n\n📍 LAST KNOWN LOCATION:\nhttps://maps.google.com/?q={}{}\n\n🕒 Time: {} | {}\n\n🔋 Battery: {}%{}\n\n🔴 This is an automated alert from Safety AI App.",
            m.name, m.phone, battery, coords, view, time, date, battery,
            contacts_section(m.contacts),
        );
    }
    format!(
        "🔋 LOW BATTERY WARNING 🔋\n\nName: {}\nPhone: {}\n\n⚠️ My phone battery is low ({}%). This is NOT an SOS — I am sharing my last known location in case my phone dies:\n\n📍 LAST KNOWN LOCATION:\nhttps://maps.google.com/?q={}\n\n🕒 Time: {} | {}\n\n🔋 Battery: {}%{}\n\n🔴 This is an automated alert from Safety AI App.",
        m.name, m.phone, battery, coords, time, date, battery,
        contacts_section(m.contacts),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bands() {
        assert!(is_battery_level_in_band("low", 15.0));
        assert!(!is_battery_level_in_band("low", 15.1));
        assert!(is_battery_level_in_band("final", 5.0));
        assert!(!is_battery_level_in_band("final", 6.0));
        assert!(!is_battery_level_in_band("low", -1.0));
        assert!(!is_battery_level_in_band("bogus", 1.0));
    }

    #[test]
    fn decide() {
        assert_eq!(decide_battery_alert(Some(10.0), Some(false), false, false, false), Some("low"));
        assert_eq!(decide_battery_alert(Some(10.0), Some(true), false, false, false), None);
        assert_eq!(decide_battery_alert(Some(4.0), None, true, false, false), Some("final"));
        // Active alert suppresses low entirely.
        assert_eq!(decide_battery_alert(Some(10.0), Some(false), true, false, false), None);
        assert_eq!(decide_battery_alert(Some(4.0), Some(false), false, true, false), None);
    }
}
