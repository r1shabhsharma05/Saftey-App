//! Port of Backend/services/sos.js — SOS message composition.
//! Caller sanitizes free-text fields first (lib/validate).

use serde_json::Value;

use super::validate::{js_num, js_time_date};

pub struct SosMessage<'a> {
    pub name: &'a str,
    pub phone: &'a str,
    pub battery: &'a str,
    pub status: &'a str,
    pub nearest_station: &'a str,
    pub lat: f64,
    pub lng: f64,
    pub contacts: &'a [Value],
    pub view_url: &'a str,
    pub when_ms: i64,
}

pub fn contacts_section(contacts: &[Value]) -> String {
    if contacts.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = contacts
        .iter()
        .map(|c| {
            let name = c.get("name").and_then(Value::as_str).unwrap_or("");
            let phone = c.get("phone").and_then(Value::as_str).unwrap_or("");
            format!(
                "• {} — {}",
                if name.is_empty() { "Unknown" } else { name },
                if phone.is_empty() { "No phone" } else { phone }
            )
        })
        .collect();
    format!("\n\n👥 Emergency contacts selected by user:\n{}", lines.join("\n"))
}

pub fn build_sos_message(m: &SosMessage) -> String {
    let (time, date) = js_time_date(m.when_ms);
    let view = if m.view_url.is_empty() {
        String::new()
    } else {
        format!("\n\n🔗 LIVE ALERT PAGE (no app needed — live location in your browser):\n{}", m.view_url)
    };
    format!(
        "🚨 EMERGENCY SOS ALERT 🚨\n\nName: {}\nPhone: {}\n\n⚠️ I AM IN DANGER. PLEASE HELP IMMEDIATELY.\n\n📍 STATIC LOCATION (Captured at SOS Trigger):\nhttps://maps.google.com/?q={},{}\n\n📡 LIVE LOCATION TRACKING (Real-Time Updates):\nhttps://maps.google.com/?q={},{}{}\n\n🕒 Time: {} | {}\n\n🚶 Status: {}\n🔋 Battery: {}%\n\n🚓 Nearest Police Station:\n{}{}\n\n🎥 Audio/Video recording started (if enabled)\n\n🔴 This is an automated alert from Safety AI App.",
        m.name,
        m.phone,
        js_num(m.lat),
        js_num(m.lng),
        js_num(m.lat),
        js_num(m.lng),
        view,
        time,
        date,
        m.status,
        m.battery,
        m.nearest_station,
        contacts_section(m.contacts),
    )
}
