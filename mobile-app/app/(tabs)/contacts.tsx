import React, { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  TextInput,
  ActivityIndicator,
  Alert,
  Linking,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Contacts from 'expo-contacts';
import { router } from 'expo-router';
import { supabase } from '../../utils/supabase';
import { secureSetItem } from '../../utils/secureStorage';
import { showAppDialog } from '../../utils/dialog';
import { Theme } from '../../constants/theme';
import ScreenBackground from '../../components/ui/ScreenBackground';
import Card from '../../components/ui/Card';
import AppleButton from '../../components/ui/AppleButton';
import StatusPill from '../../components/ui/StatusPill';
import SectionHeader from '../../components/ui/SectionHeader';

interface DeviceContact {
  key: string; // normalized phone (last 10 digits) — selection/match key
  name: string;
  phone: string; // display number, as stored on the device
}

/** Match key for a phone number: digits only, last 10 (drops +, country code, spaces). */
const phoneKey = (phone: string) => phone.replace(/[^0-9]/g, '').slice(-10);

export default function EmergencyContactsScreen() {
  const [userId, setUserId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [permission, setPermission] = useState<'unknown' | 'granted' | 'denied'>('unknown');
  const [signedOut, setSignedOut] = useState(false);
  const [canAskAgain, setCanAskAgain] = useState(true);
  const [deviceContacts, setDeviceContacts] = useState<DeviceContact[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const load = async () => {
    setLoading(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        // Signed out is NOT a contacts-permission problem — the old
        // code set permission 'denied' here, so a signed-out user got
        // an "ALLOW CONTACTS" card that could never fix anything.
        setSignedOut(true);
        return;
      }
      setUserId(user.id);

      // Already-saved emergency contacts — used to pre-select rows.
      const { data: saved, error } = await supabase
        .from('emergency_contacts')
        .select('name, phone')
        .eq('user_id', user.id);
      if (error) console.log('Saved contacts fetch failed:', error.message);
      const savedKeys = new Set<string>((saved ?? []).map((c: any) => phoneKey(String(c.phone ?? ''))));

      await loadDeviceContacts(savedKeys);
    } catch (err) {
      console.log('Contacts load error:', err);
    } finally {
      setLoading(false);
    }
  };

  const loadDeviceContacts = async (preSelected: Set<string>) => {
    const { status, canAskAgain: ask } = await Contacts.requestPermissionsAsync();
    setCanAskAgain(ask);
    if (status !== 'granted') {
      setPermission('denied');
      return;
    }
    setPermission('granted');

    const { data } = await Contacts.getContactsAsync({
      fields: [Contacts.Fields.PhoneNumbers],
    });

    const byKey = new Map<string, DeviceContact>();
    for (const contact of data) {
      for (const entry of contact.phoneNumbers ?? []) {
        const number = (entry.number || '').trim();
        if (!number) continue;
        const key = phoneKey(number);
        if (key.length < 7 || byKey.has(key)) continue;
        byKey.set(key, {
          key,
          name: contact.name || 'Unknown',
          phone: number,
        });
      }
    }
    const list = Array.from(byKey.values()).sort((a, b) => a.name.localeCompare(b.name));
    setDeviceContacts(list);

    // Pre-select rows the user already saved (matched by phone).
    setSelected((prev) => {
      const next = new Set<string>(prev);
      for (const c of list) {
        if (preSelected.has(c.key)) next.add(c.key);
      }
      return next;
    });
  };

  const handleGrantPermission = async () => {
    if (!canAskAgain) {
      Linking.openSettings();
      return;
    }
    setLoading(true);
    try {
      const { data: saved } = userId
        ? await supabase.from('emergency_contacts').select('phone').eq('user_id', userId)
        : { data: null };
      const savedKeys = new Set<string>((saved ?? []).map((c: any) => phoneKey(String(c.phone ?? ''))));
      await loadDeviceContacts(savedKeys);
    } finally {
      setLoading(false);
    }
  };

  const toggle = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleSave = async () => {
    if (!userId) {
      showAppDialog('Not signed in', 'Please sign in again to save emergency contacts.');
      return;
    }
    const chosen = deviceContacts.filter((c) => selected.has(c.key));
    setSaving(true);
    try {
      // Diff-based save. The old flow deleted ALL rows and then
      // inserted the new selection: if the insert failed, the user's
      // saved SOS contacts were gone server-side while the phone kept
      // a stale local cache. Now additions are inserted first and only
      // true removals are deleted — a failure at any step leaves the
      // previously saved set intact. (Keyed by phone: a name edit on
      // an already-saved number is not re-written.)
      //
      // "True removals" means contacts THIS device can see: a server
      // row whose phone is in this phone's address book but no longer
      // selected. Rows saved from another phone (or for numbers no
      // longer in this address book) are invisible here — deleting
      // them on an unrelated Save silently dropped SOS recipients
      // after a phone switch, so they are kept and stay in the local
      // SOS cache below.
      const { data: existingRows, error: fetchError } = await supabase
        .from('emergency_contacts')
        .select('id, name, phone')
        .eq('user_id', userId);
      if (fetchError) throw fetchError;

      const existingKeys = new Set(
        (existingRows ?? []).map((r: any) => phoneKey(String(r.phone ?? '')))
      );
      const chosenKeys = new Set(chosen.map((c) => phoneKey(c.phone)));
      const deviceKeys = new Set(deviceContacts.map((c) => phoneKey(c.phone)));

      const toInsert = chosen.filter((c) => !existingKeys.has(phoneKey(c.phone)));
      if (toInsert.length > 0) {
        const { error: insertError } = await supabase.from('emergency_contacts').insert(
          toInsert.map((c) => ({ user_id: userId, name: c.name, phone: c.phone }))
        );
        if (insertError) throw insertError;
      }

      const toDeleteIds = (existingRows ?? [])
        .filter((r: any) => {
          const key = phoneKey(String(r.phone ?? ''));
          return deviceKeys.has(key) && !chosenKeys.has(key);
        })
        .map((r: any) => r.id);
      if (toDeleteIds.length > 0) {
        // (NV6) Scope the delete to this user's rows: the id list is
        // built from rows the user could see, but the delete itself
        // must not trust that — a stale or tampered id must not remove
        // another user's contact.
        const { error: deleteError } = await supabase
          .from('emergency_contacts')
          .delete()
          .eq('user_id', userId)
          .in('id', toDeleteIds);
        if (deleteError) throw deleteError;
      }

      // Contacts saved on other devices stay SOS recipients too —
      // they remain in the local cache the SOS screen reads.
      const foreignRows = (existingRows ?? [])
        .filter((r: any) => !deviceKeys.has(phoneKey(String(r.phone ?? ''))))
        .map((r: any) => ({ name: String(r.name ?? ''), phone: String(r.phone ?? '') }));
      const savedSet = [...chosen.map((c) => ({ name: c.name, phone: c.phone })), ...foreignRows];

      // Local cache — the SOS screen reads this at send time.
      // Secure storage, not plaintext AsyncStorage: names + phones.
      await secureSetItem('emergencyContacts', JSON.stringify(savedSet));

      showAppDialog(
        'Contacts saved',
        savedSet.length > 0
          ? `${savedSet.length} contact${savedSet.length === 1 ? '' : 's'} will receive your SOS.`
          : 'Your SOS contact list is now empty.'
      );
    } catch (err: any) {
      console.error('Save contacts error:', err);
      showAppDialog('Save failed', err?.message || 'Could not save contacts. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return deviceContacts;
    const qDigits = q.replace(/[^0-9]/g, '');
    return deviceContacts.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        // Phone match only when the query actually has digits: for a
        // name-only query qDigits is '' and ''.includes('') is true for
        // EVERY contact — the old code returned the full list, so search
        // looked completely broken.
        (qDigits.length > 0 && c.phone.replace(/[^0-9]/g, '').includes(qDigits))
    );
  }, [deviceContacts, search]);

  const selectedCount = selected.size;

  return (
    <View style={styles.root}>
      <View style={styles.container}>
        <View style={styles.header}>
          <Text style={styles.headerTitle}>Emergency Contacts</Text>
          <Text style={styles.headerSub}>
            Pick who should be alerted when you trigger SOS. Selected contacts are attached to every SOS alert.
          </Text>
        </View>

        <View>
          <Card style={styles.countCard}>
            <Ionicons name="people" size={20} color={Theme.colors.primary} />
            <Text style={styles.countText}>
              {selectedCount} contact{selectedCount === 1 ? '' : 's'} will receive your SOS
            </Text>
            <StatusPill
              label={selectedCount > 0 ? 'Armed' : 'Empty'}
              color={selectedCount > 0 ? Theme.colors.success : Theme.colors.warning}
              pulse={selectedCount > 0}
            />
          </Card>
        </View>

        {loading ? (
          <View style={styles.centerBox}>
            <ActivityIndicator size="large" color={Theme.colors.primary} />
            <Text style={styles.centerText}>Loading contacts…</Text>
          </View>
        ) : signedOut ? (
          <View>
            <Card style={styles.permCard}>
              <Ionicons name="person-circle-outline" size={30} color={Theme.colors.primary} />
              <Text style={styles.permTitle}>Sign in needed</Text>
              <Text style={styles.permText}>
                You are signed out. Sign in again to choose and save your SOS contacts.
              </Text>
              <AppleButton title="Go to sign in" variant="tinted" onPress={() => router.replace('/login')} />
            </Card>
          </View>
        ) : permission !== 'granted' ? (
          <View>
            <Card style={styles.permCard}>
              <Ionicons name="lock-closed-outline" size={30} color={Theme.colors.primary} />
              <Text style={styles.permTitle}>Contacts access needed</Text>
              <Text style={styles.permText}>
                SafeLife reads your contacts only to let you choose SOS recipients. Nothing is uploaded
                unless you select it and tap Save.
              </Text>
              <AppleButton
                title={canAskAgain ? 'Allow contacts' : 'Open settings'}
                variant="tinted"
                onPress={handleGrantPermission}
              />
            </Card>
          </View>
        ) : (
          <>
            <View>
              <View style={styles.searchCard}>
                <Ionicons name="search-outline" size={18} color={Theme.colors.onSurfaceVariant} />
                <TextInput
                  style={styles.searchInput}
                  placeholder="Search contacts…"
                  placeholderTextColor={Theme.colors.onSurfaceVariant}
                  value={search}
                  onChangeText={setSearch}
                  autoCorrect={false}
                />
                {search.length > 0 && (
                  <TouchableOpacity onPress={() => setSearch('')} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
                    <Ionicons name="close-circle" size={18} color={Theme.colors.onSurfaceVariant} />
                  </TouchableOpacity>
                )}
              </View>
            </View>

            <View style={styles.sectionWrap}>
              <SectionHeader
                icon={<Ionicons name="call-outline" size={18} color={Theme.colors.primary} />}
                title={`All contacts · ${filtered.length}`}
              />
            </View>

            <ScrollView style={styles.list} contentContainerStyle={styles.listContent} showsVerticalScrollIndicator={false}>
              {filtered.length === 0 ? (
                <Text style={styles.emptyText}>
                  {deviceContacts.length === 0
                    ? 'No contacts with phone numbers found on this device.'
                    : 'No contacts match your search.'}
                </Text>
              ) : (
                filtered.map((contact) => {
                  const isSelected = selected.has(contact.key);
                  return (
                    <TouchableOpacity
                      key={contact.key}
                      style={[styles.row, isSelected && styles.rowSelected]}
                      onPress={() => toggle(contact.key)}
                      activeOpacity={0.75}
                    >
                      <View style={[styles.checkbox, isSelected && styles.checkboxChecked]}>
                        {isSelected && <Ionicons name="checkmark" size={15} color="#FFFFFF" />}
                      </View>
                      <View style={styles.rowTextBox}>
                        <Text style={styles.rowName} numberOfLines={1}>{contact.name}</Text>
                        <Text style={styles.rowPhone} numberOfLines={1}>{contact.phone}</Text>
                      </View>
                      <Ionicons
                        name={isSelected ? 'shield-checkmark' : 'shield-outline'}
                        size={18}
                        color={isSelected ? Theme.colors.success : Theme.colors.onSurfaceVariant}
                      />
                    </TouchableOpacity>
                  );
                })
              )}
              <View style={{ height: 12 }} />
            </ScrollView>

            <View style={styles.saveBar}>
              <AppleButton
                title="Save contacts"
                onPress={handleSave}
                loading={saving}
                disabled={saving}
                icon={<Ionicons name="save-outline" size={17} color="#FFFFFF" />}
              />
            </View>
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Theme.colors.surface },
  container: { flex: 1, paddingHorizontal: 20, paddingTop: 64 },
  header: { marginBottom: 18 },
  headerTitle: { ...Theme.type.title1, color: Theme.colors.onSurface },
  headerSub: { ...Theme.type.body, fontSize: 12.5, lineHeight: 18, color: Theme.colors.onSurfaceVariant, marginTop: 8 },
  countCard: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16, marginBottom: 16 },
  countText: { flex: 1, ...Theme.type.subhead, fontWeight: '600', fontSize: 13.5, color: Theme.colors.onSurface },
  centerBox: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14 },
  centerText: { ...Theme.type.caption1, fontSize: 11, color: Theme.colors.primaryText },
  permCard: { padding: 24, alignItems: 'center', gap: 12 },
  permTitle: { ...Theme.type.title3, color: Theme.colors.onSurface },
  permText: { ...Theme.type.body, fontSize: 13, lineHeight: 19, color: Theme.colors.onSurfaceVariant, textAlign: 'center' },
  searchCard: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 4, backgroundColor: Theme.colors.systemFill, borderRadius: 12 },
  searchInput: { flex: 1, ...Theme.type.body, fontSize: 14, color: Theme.colors.onSurface, paddingVertical: 10 },
  sectionWrap: { marginTop: 18, marginBottom: 4 },
  list: { flex: 1 },
  listContent: { paddingTop: 6 },
  emptyText: { ...Theme.type.body, fontSize: 13, color: Theme.colors.onSurfaceVariant, textAlign: 'center', marginTop: 30, lineHeight: 19 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 13,
    paddingHorizontal: 14,
    paddingVertical: 13,
    marginBottom: 9,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: Theme.colors.outlineVariant,
    backgroundColor: Theme.colors.surfaceContainer,
  },
  rowSelected: { borderColor: Theme.colors.primary, backgroundColor: Theme.colors.primaryContainer },
  checkbox: {
    width: 24,
    height: 24,
    borderRadius: 8,
    borderWidth: 1.5,
    borderColor: Theme.colors.outlineVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxChecked: { backgroundColor: Theme.colors.primaryFill, borderColor: Theme.colors.primaryFill },
  rowTextBox: { flex: 1 },
  rowName: { ...Theme.type.subhead, fontWeight: '600', fontSize: 14.5, color: Theme.colors.onSurface },
  rowPhone: { ...Theme.type.body, fontSize: 12, color: Theme.colors.onSurfaceVariant, marginTop: 2 },
  // Bottom breathing room only — the tab layout's sceneStyle ends the
  // screen at the bar's top edge, so the old 112 px clearance for the
  // floating bar is no longer needed.
  saveBar: { paddingTop: 10, paddingBottom: 20 },
});
