import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Alert,
  Platform,
  Switch,
  TextInput,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import * as ImagePicker from 'expo-image-picker';
import { supabase } from '../../utils/supabase';
import { showAppDialog } from '../../utils/dialog';
import { ensureProfile } from '../../utils/auth';
import { getBackendUrl } from '../../utils/backendUrl';
import { deleteAccount } from '../../utils/phoneAuth';
import { signInWithGoogle } from '../../utils/googleAuth';
import {
  authenticateForUnlock,
  getBiometricCapability,
  isBiometricLockEnabled,
  setBiometricLockEnabled,
} from '../../utils/biometricLock';
import { MAX_AVATAR_BYTES, detectImageMime } from '../../utils/mediaValidation';

// The avatars bucket is PRIVATE (locked down 2026-10-22): profiles.avatar_url
// stores the storage PATH ("<uid>/avatar.jpg"), never a URL. Display needs a
// short-lived signed URL, minted on every profile load / photo change.
// Legacy rows stored a full public URL — the path is extracted from those.
const AVATAR_SIGN_TTL_SECONDS = 3600;
// Stale-while-revalidate cache for the profile row (B12): the last
// loaded profile renders instantly on revisit; the signed avatar URL
// is never cached (it expires within the hour) and re-mints on refresh.
const PROFILE_CACHE_KEY = 'cachedProfile';
const resolveAvatarDisplayUrl = async (stored: string | null, uid: string | null): Promise<string | null> => {
  if (!stored || !uid) return null;
  const match = stored.match(/avatars\/(.+?)(\?|$)/);
  const path = stored.startsWith('http') ? (match ? match[1] : null) : stored;
  if (!path) return null;
  // (NV4) The path's first segment must be the caller's own uid:
  // profiles.avatar_url is client-writable, so without this check a
  // row pointing at another user's "<uid>/avatar.jpg" would mint a
  // signed URL for someone else's private photo.
  if (path.split('/')[0] !== uid) return null;
  const { data, error } = await supabase.storage
    .from('avatars')
    .createSignedUrl(path, AVATAR_SIGN_TTL_SECONDS);
  return error ? null : data.signedUrl;
};
import { useRouter } from 'expo-router';
import { Theme } from '../../constants/theme';
import ScreenBackground from '../../components/ui/ScreenBackground';
import Card from '../../components/ui/Card';
import StatusPill from '../../components/ui/StatusPill';
import SectionHeader from '../../components/ui/SectionHeader';
import { fetchAuditEvents, type AuditLogResult } from '../../utils/auditLog';

export default function PremiumProfileScreen() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [profile, setProfile] = useState<any>(null);
  // Which account the on-screen (possibly cached) profile belongs to
  // — a cached row from another account must never flash as this user's.
  const shownProfileIdRef = useRef<string | null>(null);
  const [avatarDisplayUrl, setAvatarDisplayUrl] = useState<string | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [auditLog, setAuditLog] = useState<AuditLogResult | null>(null);
  // Biometric app lock: the row below is the real toggle now.
  const [bioEnabled, setBioEnabled] = useState(false);
  const [bioAvailable, setBioAvailable] = useState(false);
  const [bioLoading, setBioLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  // null = provider not checked yet (password field shown by default);
  // true = Google-only account — no password exists to ask for.
  const [deleteGoogleOnly, setDeleteGoogleOnly] = useState<boolean | null>(null);

  useEffect(() => {
    // Stale-while-revalidate: the last profile renders instantly and
    // the network refreshes it behind — the old code awaited four
    // sequential calls (session, ensure, select, signed URL) before
    // showing anything, 10–15 s on revisit.
    void (async () => {
      try {
        const raw = await AsyncStorage.getItem(PROFILE_CACHE_KEY);
        if (raw) {
          const cached = JSON.parse(raw);
          if (cached && typeof cached.id === 'string') {
            shownProfileIdRef.current = cached.id;
            setProfile(cached);
            setUserId(cached.id);
            setLoading(false);
          }
        }
      } catch {
        /* no cache — the loader stays until the fetch lands */
      }
      await fetchProfile();
    })();
    fetchAuditEvents().then(setAuditLog);
  }, []);

  useEffect(() => {
    void (async () => {
      const { hasHardware, isEnrolled } = await getBiometricCapability();
      setBioAvailable(hasHardware && isEnrolled);
      setBioEnabled(await isBiometricLockEnabled());
      setBioLoading(false);
    })();
  }, []);

  // Enabling proves it is the owner enrolling the lock; disabling
  // needs no prompt. Unavailable hardware → plain message, never a
  // lock the user cannot open.
  const toggleBiometricLock = async (value: boolean) => {
    if (!bioAvailable) {
      showAppDialog(
        'Biometrics Unavailable',
        'This device has no fingerprint or face unlock set up. Set one up in your device settings first.'
      );
      return;
    }
    if (value && !(await authenticateForUnlock())) return;
    await setBiometricLockEnabled(value);
    setBioEnabled(value);
  };

  const fetchProfile = async () => {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        router.replace('/login');
        return;
      }
      setUserId(user.id);
      // A cached profile from another account (sign-out → sign-in as
      // someone else) must never flash as this user's: drop it and
      // go back to the loader.
      if (shownProfileIdRef.current && shownProfileIdRef.current !== user.id) {
        shownProfileIdRef.current = null;
        await AsyncStorage.removeItem(PROFILE_CACHE_KEY).catch(() => {});
        setProfile(null);
        setLoading(true);
      }
      // Users who signed up before the profiles flow existed may have
      // no row — create it from auth metadata before selecting.
      await ensureProfile(user);
      const { data, error } = await supabase.from('profiles').select('*').eq('id', user.id).single();
      if (error) throw error;
      setProfile(data);
      shownProfileIdRef.current = user.id;
      await AsyncStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(data)).catch(() => {});
      setLoadError(null);
      setAvatarDisplayUrl(await resolveAvatarDisplayUrl(data?.avatar_url, user.id));
    } catch (error: any) {
      console.error('Profile fetch error:', error);
      // A failed load used to render as a fake EMPTY profile (blank
      // name, '—' fields) with no way to retry. Surface it honestly.
      setLoadError('Your profile could not be loaded. Check your connection and try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleChangePhoto = async () => {
    try {
      if (!userId) {
        showAppDialog('Not signed in', 'Please sign in again to change your photo.');
        return;
      }
      // Chrome counts the file-picker click as a user gesture only
      // when it happens inside the tap — an awaited permission prompt
      // first breaks the chain and the picker never opens, so on web
      // the picker launches directly (the browser asks for the file
      // itself; no media-library permission exists there).
      if (Platform.OS !== 'web') {
        const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!perm.granted) {
          showAppDialog('Permission needed', 'Allow photo access in Settings to set a profile photo.');
          return;
        }
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.7,
      });
      if (result.canceled || !result.assets?.length) return;

      const asset = result.assets[0];
      // Cap the upload BEFORE reading the file into memory: a panorama
      // from the library can be tens of MB, and the old code buffered the
      // whole thing. fileSize may be absent on some platforms, so the
      // buffer length is re-checked after the read.
      if ((asset.fileSize ?? 0) > MAX_AVATAR_BYTES) {
        showAppDialog('Photo too large', 'Please choose a photo under 5 MB.');
        return;
      }

      setUploadingPhoto(true);
      // Upload to the private `avatars` bucket under the user's own uid
      // folder (storage RLS only allows writes there).
      const arrayBuffer = await (await fetch(asset.uri)).arrayBuffer();
      const bytes = new Uint8Array(arrayBuffer);
      // The picker's mime/extension claim proves nothing — verify the
      // actual bytes, or a renamed binary lands in the bucket as avatar.jpg.
      const mime = detectImageMime(bytes);
      if (bytes.byteLength > MAX_AVATAR_BYTES || !mime) {
        setUploadingPhoto(false);
        showAppDialog(
          'Upload failed',
          !mime
            ? 'That file is not a photo we can use. Please pick a JPEG, PNG, WebP or GIF image.'
            : 'Please choose a photo under 5 MB.'
        );
        return;
      }
      const path = `${userId}/avatar.jpg`;
      const { error: uploadError } = await supabase.storage
        .from('avatars')
        .upload(path, arrayBuffer, { contentType: mime, upsert: true });
      if (uploadError) throw uploadError;

      // Private bucket: profiles.avatar_url stores the PATH (never a URL);
      // the photo is displayed through a short-lived signed URL.
      // .select() so a zero-row update (profile row missing) surfaces
      // as an error instead of a silent "Photo updated" that saved
      // nothing — PostgREST updates matching no rows return no error.
      const { data: updated, error: updateError } = await supabase
        .from('profiles')
        .update({ avatar_url: path })
        .eq('id', userId)
        .select('id');
      if (updateError) throw updateError;
      if (!updated || updated.length === 0) {
        throw new Error('Profile not found yet — pull to refresh and try again.');
      }

      setProfile((prev: any) => (prev ? { ...prev, avatar_url: path } : prev));
      setAvatarDisplayUrl(await resolveAvatarDisplayUrl(path, userId));
      showAppDialog('Photo updated', 'Your profile photo has been changed.');
    } catch (err: any) {
      console.error('Change photo error:', err);
      showAppDialog('Upload failed', err?.message || 'Could not update your photo. Please try again.');
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handleSignOut = async () => {
    try {
      const { error } = await supabase.auth.signOut();
      if (error) throw error;
    } catch (err: any) {
      showAppDialog('System Error', 'Failed to close session: ' + err.message);
    }
  };

  // L9: sign out of ALL devices — revokes every session, not just
  // this one (plain signOut above is local-scope only, so a stolen
  // session on another device survives a logout). Confirm first:
  // this signs the user out everywhere, including this device.
  const handleSignOutAll = () => {
    showAppDialog('Sign Out Everywhere?', 'This signs you out on all devices, including this one. Use it if you think someone else is signed in as you.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign Out Everywhere',
        onPress: async () => {
          try {
            const { error } = await supabase.auth.signOut({ scope: 'global' });
            if (error) throw error;
          } catch (err: any) {
            showAppDialog('System Error', 'Failed to sign out everywhere: ' + err.message);
          }
        },
      },
    ]);
  };

  // Delete account (12.3/13.6): re-auth first (proves the person
  // holding the unlocked phone owns the account), then
  // DELETE /auth/account wipes the server-side data, then sign out.
  // The local session is never trusted as the re-auth on its own —
  // and the backend now requires a FRESH session (last sign-in
  // within 15 min, else 401 REAUTH_REQUIRED).
  //
  // Google-only accounts have no password: signInWithPassword can
  // never succeed for them, so they re-auth with a fresh Google
  // OAuth sign-in instead. Provider detection: the identities list
  // (fallback: app_metadata.provider) — Google-only means every
  // identity is 'google' and none is 'email'.
  const FRESH_SESSION_MS = 15 * 60 * 1000;
  const isGoogleOnlyAccount = (user: { identities?: { provider?: string }[] | null; app_metadata?: { provider?: string } }): boolean => {
    if (user.identities && user.identities.length > 0) {
      return user.identities.every((i) => i.provider === 'google');
    }
    return user.app_metadata?.provider === 'google';
  };
  const isSessionFresh = (user: { last_sign_in_at?: string }): boolean => {
    if (!user.last_sign_in_at) return false;
    const last = Date.parse(user.last_sign_in_at);
    return Number.isFinite(last) && Date.now() - last < FRESH_SESSION_MS;
  };
  // Re-authenticate for deletion by the account's provider. Returns
  // true only when the session is fresh afterwards.
  const reauthForDelete = async (
    user: { email?: string; last_sign_in_at?: string; identities?: { provider?: string }[] | null; app_metadata?: { provider?: string } },
    googleOnly: boolean
  ): Promise<boolean> => {
    if (googleOnly) {
      const { error } = await signInWithGoogle();
      if (error) {
        showAppDialog('Google Sign-In Failed', error);
        return false;
      }
      const { data: { user: freshUser } } = await supabase.auth.getUser();
      if (!freshUser || !isSessionFresh(freshUser)) {
        showAppDialog(
          'Delete Failed',
          'Google sign-in did not complete. Your account was not deleted.'
        );
        return false;
      }
      return true;
    }
    if (!deletePassword) {
      showAppDialog('Password Required', 'Enter your password to confirm deletion.');
      return false;
    }
    if (!user.email) return false;
    const { error: authError } = await supabase.auth.signInWithPassword({
      email: user.email,
      password: deletePassword,
    });
    if (authError) {
      showAppDialog('Delete Failed', 'Incorrect password. Your account was not deleted.');
      return false;
    }
    return true;
  };

  const openDeleteConfirm = async () => {
    const { data: { user } } = await supabase.auth.getUser();
    setDeleteGoogleOnly(user ? isGoogleOnlyAccount(user) : null);
    setDeleting(true);
  };

  const handleDeleteAccount = async () => {
    if (deleteBusy) return;
    const { data: { user } } = await supabase.auth.getUser();
    if (!user || !profile?.email) {
      showAppDialog('Delete Failed', 'Could not confirm your account. Please try again.');
      return;
    }
    const googleOnly = isGoogleOnlyAccount(user);
    setDeleteGoogleOnly(googleOnly);
    setDeleteBusy(true);
    try {
      // Fresh session required: re-auth first when the last sign-in
      // is older than 15 min (Google-only: fresh OAuth; password
      // accounts: password re-auth). When the session IS fresh, a
      // password account still proves possession with the password;
      // a fresh Google session needs no extra step.
      if (!isSessionFresh(user)) {
        if (!(await reauthForDelete(user, googleOnly))) return;
      } else if (!googleOnly) {
        if (!(await reauthForDelete(user, false))) return;
      }
      let res = await deleteAccount(getBackendUrl());
      if (!res.success && res.reauthRequired) {
        // Session aged out between the check and the call: re-auth
        // once and retry once — then report honestly either way.
        if (!(await reauthForDelete(user, googleOnly))) return;
        res = await deleteAccount(getBackendUrl());
      }
      if (!res.reached || !res.success) {
        showAppDialog(
          'Delete Failed',
          res.reached
            ? res.reauthRequired
              ? 'Your session is too old to delete the account. Please sign in again and retry.'
              : 'The account could not be deleted. Please try again.'
            : 'Could not reach the SafeLife servers. Check your internet and try again.'
        );
        return;
      }
      setDeletePassword('');
      setDeleting(false);
      await supabase.auth.signOut();
    } catch (err: any) {
      showAppDialog('Delete Failed', err?.message || 'The account could not be deleted.');
    } finally {
      setDeleteBusy(false);
    }
  };

  if (loading) {
    return (
      <View style={styles.root}>
        <View style={styles.loaderContainer}>
          <ActivityIndicator size="large" color={Theme.colors.primary} />
          <Text style={styles.loaderText}>Loading profile…</Text>
        </View>
      </View>
    );
  }

  if (loadError && !profile) {
    return (
      <View style={styles.root}>
        <View style={styles.loaderContainer}>
          <Text style={styles.loaderText}>{loadError}</Text>
          <TouchableOpacity
            onPress={() => {
              setLoading(true);
              fetchProfile();
            }}
          >
            <Text style={[styles.loaderText, { color: Theme.colors.primaryText, marginTop: 14 }]}>Retry</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <View style={styles.fixedLogoutRow}>
        <TouchableOpacity
          onPress={handleSignOutAll}
          style={styles.signOutAllBtn}
          activeOpacity={0.7}
          hitSlop={{ top: 20, bottom: 20, left: 20, right: 20 }}
        >
          <Text style={styles.signOutAllText}>Sign out of all devices</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={handleSignOut}
          activeOpacity={0.7}
          hitSlop={{ top: 20, bottom: 20, left: 20, right: 20 }}
        >
          <View style={styles.logoutBtn}>
            <Ionicons name="log-out-outline" size={22} color={Theme.colors.error} />
          </View>
        </TouchableOpacity>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        <View style={styles.header}>
          <Text style={styles.headerTitle}>Profile</Text>
        </View>

        {/* Profile hero */}
        <View style={styles.profileHero}>
          <View style={styles.avatarGlow}>
            <View style={styles.avatarInner}>
              {avatarDisplayUrl ? (
                <Image
                  source={{ uri: avatarDisplayUrl }}
                  style={styles.avatarImage}
                  contentFit="cover"
                  transition={300}
                />
              ) : (
                <Ionicons name="person" size={52} color={Theme.colors.primary} />
              )}
            </View>
          </View>
          <TouchableOpacity
            style={styles.changePhotoBtn}
            onPress={handleChangePhoto}
            activeOpacity={0.8}
            disabled={uploadingPhoto}
          >
            {uploadingPhoto ? (
              <ActivityIndicator size="small" color={Theme.colors.primary} />
            ) : (
              <Ionicons name="camera-outline" size={15} color={Theme.colors.primary} />
            )}
            <Text style={styles.changePhotoText}>{uploadingPhoto ? 'Uploading…' : 'Change photo'}</Text>
          </TouchableOpacity>
          <Text style={styles.userName}>
            {profile?.first_name} {profile?.last_name}
          </Text>
          <View style={styles.idRow}>
            <StatusPill label={`ID · ${profile?.unique_id ?? '—'}`} color={Theme.colors.primaryContainer} />
          </View>
        </View>

        {/* Info grid */}
        <View style={styles.infoGrid}>
          <Card style={styles.infoCard}>
            <View style={styles.cardHeader}>
              <Ionicons name="mail-outline" size={15} color={Theme.colors.primary} />
              <Text style={styles.cardLabel}>Email</Text>
            </View>
            <Text style={styles.cardValue} numberOfLines={1}>
              {profile?.email ?? '—'}
            </Text>
          </Card>
          <Card style={styles.infoCard}>
            <View style={styles.cardHeader}>
              <Ionicons name="call-outline" size={15} color={Theme.colors.primary} />
              <Text style={styles.cardLabel}>Phone</Text>
            </View>
            <Text style={styles.cardValue} numberOfLines={1}>
              {profile?.phone ?? '—'}
            </Text>
          </Card>
        </View>

        {/* Security protocol */}
        <View>
          <View style={styles.sectionWrap}>
            <SectionHeader
              icon={<Ionicons name="shield-checkmark-outline" size={18} color={Theme.colors.primary} />}
              title="Security"
            />
          </View>
          <Card style={styles.menuItem}>
            <Ionicons name="finger-print-outline" size={20} color={Theme.colors.onSurface} />
            <Text style={styles.menuLabel}>Biometric lock</Text>
            {bioLoading ? (
              <ActivityIndicator size="small" color={Theme.colors.onSurfaceVariant} />
            ) : bioAvailable ? (
              <Switch value={bioEnabled} onValueChange={toggleBiometricLock} />
            ) : (
              <Text style={styles.menuNote}>Unavailable</Text>
            )}
          </Card>
          <Card style={styles.menuItem}>
            <Ionicons name="shield-half-outline" size={20} color={Theme.colors.onSurface} />
            <Text style={styles.menuLabel}>Vault protection</Text>
            <StatusPill label="Active" color={Theme.colors.success} pulse />
          </Card>
          <Card style={styles.menuItem}>
            <Ionicons name="notifications-outline" size={20} color={Theme.colors.onSurface} />
            <Text style={styles.menuLabel}>SOS broadcast</Text>
            <StatusPill label="Armed" color={Theme.colors.warning} />
          </Card>
        </View>

        {/* Audit log (D23 admin basics) — recent backend audit events,
            newest first. The fetch never throws: every failure is an
            honest state, so the profile screen cannot crash on it. */}
        <View>
          <View style={styles.sectionWrap}>
            <SectionHeader
              icon={<Ionicons name="list-outline" size={18} color={Theme.colors.primary} />}
              title="Audit log"
            />
          </View>
          {auditLog === null ? (
            <Text style={styles.auditNote}>Loading audit log…</Text>
          ) : !auditLog.ok ? (
            <Text style={styles.auditNote}>
              {auditLog.reason === 'not-configured'
                ? 'Audit log unavailable — Supabase not configured.'
                : auditLog.reason === 'unauthorized'
                  ? 'Audit log unavailable — sign-in required.'
                  : auditLog.reason === 'forbidden'
                  ? 'Audit log unavailable — admin access required.'
                  : 'Audit log unavailable — backend unreachable.'}
            </Text>
          ) : auditLog.events.length === 0 ? (
            <Text style={styles.auditNote}>No audit events yet.</Text>
          ) : (
            auditLog.events.map((event) => (
              <Card key={`${event.ts}-${event.action}`} style={styles.auditRow}>
                <Text style={styles.auditAction}>{event.action}</Text>
                <Text style={styles.auditTime}>{new Date(event.ts).toLocaleString()}</Text>
              </Card>
            ))
          )}
        </View>

        {/* Delete account (12.3/13.6) — next to sign-out, with
            confirmation + password re-auth before anything is sent. */}
        <View>
          <View style={styles.sectionWrap}>
            <SectionHeader
              icon={<Ionicons name="trash-outline" size={18} color={Theme.colors.error} />}
              title="Danger zone"
            />
          </View>
          {!deleting ? (
            <TouchableOpacity
              style={styles.deleteBtn}
              onPress={() => void openDeleteConfirm()}
              activeOpacity={0.8}
            >
              <Text style={styles.deleteBtnText}>Delete account</Text>
            </TouchableOpacity>
          ) : (
            <Card style={styles.deleteCard}>
              <Text style={styles.deleteWarn}>
                This permanently deletes your account, profile, contacts, guardians, journeys and
                alerts. This cannot be undone.
              </Text>
              {deleteGoogleOnly === true ? (
                <Text style={styles.deleteWarn}>
                  Your account uses Google sign-in, so there is no password to enter — tapping
                  delete will ask you to confirm with Google instead.
                </Text>
              ) : (
                <TextInput
                  style={styles.deleteInput}
                  placeholder="Enter your password to confirm"
                  placeholderTextColor={Theme.colors.onSurfaceVariant}
                  value={deletePassword}
                  onChangeText={setDeletePassword}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              )}
              <View style={styles.deleteRow}>
                <TouchableOpacity
                  style={styles.deleteCancel}
                  onPress={() => {
                    setDeleting(false);
                    setDeletePassword('');
                  }}
                  disabled={deleteBusy}
                  activeOpacity={0.8}
                >
                  <Text style={styles.deleteCancelText}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.deleteConfirm}
                  onPress={handleDeleteAccount}
                  disabled={deleteBusy}
                  activeOpacity={0.8}
                >
                  <Text style={styles.deleteConfirmText}>
                    {deleteBusy ? 'Deleting…' : 'Delete permanently'}
                  </Text>
                </TouchableOpacity>
              </View>
            </Card>
          )}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Theme.colors.surface },
  loaderContainer: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14 },
  loaderText: { ...Theme.type.caption1, fontSize: 11, color: Theme.colors.primaryText },
  scrollContent: { padding: 20, paddingTop: 64 },
  header: { marginBottom: 26 },
  headerTitle: { ...Theme.type.title1, color: Theme.colors.onSurface },
  fixedLogoutRow: {
    position: 'absolute',
    right: 20,
    top: 62,
    zIndex: 999,
    flexDirection: 'row',
    gap: 10,
    alignItems: 'center',
  },
  signOutAllBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: Theme.colors.errorContainer,
  },
  signOutAllText: { ...Theme.type.caption1, fontWeight: '600', color: Theme.colors.error },
  logoutBtn: {
    width: 46,
    height: 46,
    borderRadius: 23,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: Theme.colors.errorContainer,
  },
  profileHero: { alignItems: 'center', marginBottom: 30 },
  avatarGlow: {
    width: 112,
    height: 112,
    borderRadius: 56,
    backgroundColor: Theme.colors.surfaceContainerLow,
    borderWidth: 1,
    borderColor: Theme.colors.outlineVariant,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  avatarInner: {
    width: '100%',
    height: '100%',
    borderRadius: 56,
    backgroundColor: Theme.colors.surfaceContainerLow,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  avatarImage: { width: '100%', height: '100%' },
  changePhotoBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: Theme.colors.primaryContainer,
  },
  changePhotoText: { ...Theme.type.caption1, fontWeight: '600', color: Theme.colors.primaryText },
  userName: { ...Theme.type.title2, color: Theme.colors.onSurface, marginTop: 16 },
  idRow: { marginTop: 10 },
  infoGrid: { flexDirection: 'row', gap: 12 },
  infoCard: { flex: 1, padding: 16 },
  cardHeader: { flexDirection: 'row', alignItems: 'center', gap: 7, marginBottom: 9 },
  cardLabel: { ...Theme.type.caption2, fontWeight: '600', color: Theme.colors.onSurfaceVariant },
  cardValue: { ...Theme.type.subhead, fontWeight: '600', fontSize: 13.5, color: Theme.colors.onSurface },
  sectionWrap: { marginTop: 28 },
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 14,
    marginBottom: 12,
    gap: 14,
  },
  menuLabel: { flex: 1, ...Theme.type.subhead, fontWeight: '600', fontSize: 14, color: Theme.colors.onSurface },
  menuNote: { ...Theme.type.body, fontSize: 12, color: Theme.colors.onSurfaceVariant },
  auditRow: { padding: 14, marginBottom: 10, gap: 4 },
  auditAction: { ...Theme.type.subhead, fontWeight: '600', fontSize: 13.5, color: Theme.colors.onSurface },
  deleteBtn: {
    alignItems: 'center',
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: Theme.colors.error,
    borderRadius: 12,
  },
  deleteBtnText: { ...Theme.type.subhead, fontWeight: '600', fontSize: 14, color: Theme.colors.error },
  deleteCard: { padding: 14, gap: 12 },
  deleteWarn: { ...Theme.type.body, fontSize: 13, color: Theme.colors.onSurfaceVariant, lineHeight: 19 },
  deleteInput: {
    ...Theme.type.body,
    fontSize: 14,
    color: Theme.colors.onSurface,
    borderWidth: 1,
    borderColor: Theme.colors.outlineVariant,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  deleteRow: { flexDirection: 'row', gap: 10 },
  deleteCancel: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 11,
    borderWidth: 1,
    borderColor: Theme.colors.outlineVariant,
    borderRadius: 10,
  },
  deleteCancelText: { ...Theme.type.subhead, fontWeight: '600', fontSize: 14, color: Theme.colors.onSurface },
  deleteConfirm: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 11,
    backgroundColor: Theme.colors.error,
    borderRadius: 10,
  },
  deleteConfirmText: { ...Theme.type.subhead, fontWeight: '600', fontSize: 14, color: '#fff' },
  auditTime: { ...Theme.type.caption2, color: Theme.colors.onSurfaceVariant },
  auditNote: { ...Theme.type.body, fontSize: 13, color: Theme.colors.onSurfaceVariant, paddingVertical: 6 },
});
