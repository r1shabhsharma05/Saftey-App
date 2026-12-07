// Guardians tab — port of mobile-app/app/(tabs)/contacts.tsx (the
// emergency-contacts picker) + app/guardian.tsx (the Guardian
// Network signup / verify / on-duty flow) + components/GuardianCard.tsx.
//
// Two lists, kept apart (see GuardiansService):
//  - Emergency contacts (Supabase `emergency_contacts`): the tick
//    chooses which of them ride the SOS payload. SOS goes ONLY to
//    the server-stored subset, so a contact must be saved here to
//    ever receive an SOS. Unticking is a send-time choice, not a
//    delete — the row stays saved server-side.
//  - The Guardian Network record: one per phone, verified by a
//    6-digit SMS code, with an on-duty toggle. There is NO backend
//    delete endpoint for it — a record can be left off duty, not
//    removed.
//
// The Expo contacts tab picks from the device address book
// (expo-contacts); no contacts plugin is in this build's pubspec, so
// contacts are added by typing name + phone. That is the honest gap,
// not a silent behaviour change.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../services/guardians_service.dart';
import '../services/location_service.dart';
import '../services/sos_service.dart';
import '../services/supabase_service.dart';
import '../theme.dart';

/// Match key for a phone number: digits only, last 10 (drops +, country
/// code, spaces) — same rule as contacts.tsx.
String _phoneKey(String phone) {
  final digits = phone.replaceAll(RegExp(r'[^0-9]'), '');
  return digits.length > 10 ? digits.substring(digits.length - 10) : digits;
}

class GuardiansScreen extends StatefulWidget {
  const GuardiansScreen({super.key});

  @override
  State<GuardiansScreen> createState() => _GuardiansScreenState();
}

class _GuardiansScreenState extends State<GuardiansScreen> {
  final _service = GuardiansService();
  final _location = LocationService();

  bool _loading = true;
  bool _signedOut = false;

  List<SavedContact> _saved = [];
  Set<String> _ticked = {};
  bool _savingContact = false;
  final _addName = TextEditingController();
  final _addPhone = TextEditingController();

  Guardian? _guardian;
  bool _guardianBusy = false;
  String? _guardianError;
  String _role = 'family';
  final _guardianName = TextEditingController();
  final _guardianPhone = TextEditingController();
  final _code = TextEditingController();
  bool _codeSent = false;
  bool _codeRequested = false;

  String? _activeAlertId;
  List<NearbyGuardian>? _nearby;
  List<GuardianAlert>? _guardianAlerts;
  String? _alertBusyId;
  Timer? _dutyTimer;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _dutyTimer?.cancel();
    _addName.dispose();
    _addPhone.dispose();
    _guardianName.dispose();
    _guardianPhone.dispose();
    _code.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
    });
    if (SupabaseService.session == null) {
      setState(() {
        _signedOut = true;
        _loading = false;
      });
      return;
    }
    final saved = await _service.fetchSavedContacts();
    final cache = await SosService().readEmergencyContacts();
    final cachedKeys = cache.map((c) => _phoneKey(c.phone)).toSet();
    Guardian? guardian;
    try {
      final raw = await const FlutterSecureStorage().read(key: GuardiansService.guardianStorageKey);
      if (raw != null) {
        final stored = jsonDecode(raw) as Map<String, dynamic>?;
        final id = stored?['id'] as String?;
        if (id != null) guardian = await _service.fetchGuardian(id);
      }
    } catch (_) {
      // Restore is best-effort.
    }
    final alertId = await SosService().readLastAlertId();
    List<NearbyGuardian>? nearby;
    List<GuardianAlert>? alerts;
    if (alertId != null) nearby = await _service.fetchNearbyGuardians(alertId: alertId);
    if (guardian != null) alerts = await _service.fetchGuardianAlerts(guardian.id);
    if (!mounted) return;
    setState(() {
      _saved = saved;
      _ticked = saved.where((c) => cachedKeys.contains(_phoneKey(c.phone))).map((c) => c.id).toSet();
      _guardian = guardian;
      _activeAlertId = alertId;
      _nearby = nearby;
      _guardianAlerts = alerts;
      _loading = false;
    });
    if (guardian != null && guardian.state == 'verified' && guardian.available) _startDutySharing();
  }

  Future<void> _syncCache() async {
    await _service.syncSosCache(_saved, _ticked);
  }

  void _snack(String text) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  Future<void> _addContact() async {
    final name = _addName.text.trim();
    final phone = _addPhone.text.trim();
    if (name.isEmpty || _phoneKey(phone).length < 7) {
      _snack('Enter a name and a valid phone number.');
      return;
    }
    setState(() => _savingContact = true);
    final row = await _service.addSavedContact(name: name, phone: phone);
    if (!mounted) return;
    setState(() => _savingContact = false);
    if (row == null) {
      _snack('Could not save the contact — check the connection and try again.');
      return;
    }
    setState(() {
      _saved = [..._saved, row];
      _ticked = {..._ticked, row.id};
      _addName.clear();
      _addPhone.clear();
    });
    await _syncCache();
    _snack('${row.name} will receive your SOS.');
  }

  Future<void> _removeContact(SavedContact contact) async {
    final ok = await _service.deleteSavedContact(contact.id);
    if (!mounted) return;
    if (!ok) {
      _snack('Could not remove the contact — try again.');
      return;
    }
    setState(() {
      _saved = _saved.where((c) => c.id != contact.id).toList();
      _ticked = _ticked.where((id) => id != contact.id).toSet();
    });
    await _syncCache();
  }

  Future<void> _toggleContact(String id, bool ticked) async {
    setState(() {
      if (ticked) {
        _ticked = {..._ticked, id};
      } else {
        _ticked = _ticked.where((x) => x != id).toSet();
      }
    });
    await _syncCache();
  }

  // --- Guardian Network ---

  Future<void> _registerGuardian() async {
    final name = _guardianName.text.trim();
    final phone = _guardianPhone.text.trim();
    if (name.isEmpty || _phoneKey(phone).length < 7) {
      setState(() => _guardianError = 'Enter your name and a valid phone number.');
      return;
    }
    setState(() {
      _guardianBusy = true;
      _guardianError = null;
    });
    final result = await _service.registerGuardian(name: name, phone: phone, role: _role);
    if (!mounted) return;
    setState(() => _guardianBusy = false);
    if (!result.reached || !result.success || result.guardian == null) {
      setState(() => _guardianError = result.error ?? 'Could not register — check the connection and try again.');
      return;
    }
    final guardian = result.guardian!;
    await const FlutterSecureStorage().write(
      key: GuardiansService.guardianStorageKey,
      value: jsonEncode({'id': guardian.id}),
    );
    setState(() => _guardian = guardian);
    await _requestCode();
  }

  Future<void> _requestCode() async {
    final guardian = _guardian;
    if (guardian == null) return;
    setState(() {
      _guardianBusy = true;
      _guardianError = null;
    });
    final result = await _service.requestVerificationCode(guardian.id);
    if (!mounted) return;
    setState(() {
      _guardianBusy = false;
      _codeRequested = true;
      _codeSent = result.sent;
    });
    if (!result.reached) {
      setState(() => _guardianError = 'Could not reach SafeLife to send the code.');
    } else if (!result.sent) {
      // Honest: SMS is unconfigured server-side (the standing httpSMS
      // blocker) — a code nobody can receive must not exist, so there
      // is nothing to type yet.
      setState(() => _guardianError =
          'SMS is not configured on the server, so the code cannot be sent yet. Verification is blocked until SMS works.');
    }
  }

  Future<void> _verifyCode() async {
    final guardian = _guardian;
    final code = _code.text.trim();
    if (guardian == null || code.length != 6) {
      setState(() => _guardianError = 'Enter the 6-digit code.');
      return;
    }
    setState(() {
      _guardianBusy = true;
      _guardianError = null;
    });
    final result = await _service.verifyGuardianCode(guardian.id, code);
    if (!mounted) return;
    setState(() => _guardianBusy = false);
    if (!result.reached || !result.success || result.guardian == null) {
      setState(() => _guardianError = result.error ?? 'Wrong or expired code — try again.');
      return;
    }
    setState(() {
      _guardian = result.guardian;
      _code.clear();
    });
    _snack('Guardian verified.');
  }

  Future<void> _toggleAvailability(bool available) async {
    final guardian = _guardian;
    if (guardian == null || guardian.state != 'verified') return;
    setState(() => _guardianBusy = true);
    final result = await _service.setAvailability(guardian.id, available);
    if (!mounted) return;
    setState(() => _guardianBusy = false);
    if (!result.reached || !result.success || result.guardian == null) {
      _snack('Could not change availability — try again.');
      return;
    }
    setState(() => _guardian = result.guardian);
    if (available) {
      _startDutySharing();
    } else {
      _dutyTimer?.cancel();
    }
  }

  // While on duty the guardian's pin is shared every 5 min (D20).
  void _startDutySharing() {
    _dutyTimer?.cancel();
    unawaited(_postDutyPin());
    _dutyTimer = Timer.periodic(const Duration(minutes: 5), (_) => unawaited(_postDutyPin()));
  }

  Future<void> _postDutyPin() async {
    final guardian = _guardian;
    if (guardian == null) return;
    final fix = await _location.getLivePinFix();
    if (fix == null) return;
    await _service.postGuardianLocation(guardian.id, fix.latitude, fix.longitude);
  }

  // --- Guardian SOS responses (D21, guardian.tsx:353-392) ---

  Future<void> _refreshGuardianAlerts() async {
    final guardian = _guardian;
    if (guardian == null) return;
    final alerts = await _service.fetchGuardianAlerts(guardian.id);
    if (mounted && alerts != null) setState(() => _guardianAlerts = alerts);
  }

  // One live pin for an ACCEPTED alert, so the victim can see help
  // coming. Accepted-only — a merely-notified guardian has not
  // consented to share location for that alert yet.
  Future<void> _shareAlertLocation(String alertId) async {
    final guardian = _guardian;
    if (guardian == null) return;
    final fix = await _location.getLivePinFix();
    if (fix == null) return;
    await _service.postGuardianAlertLocation(
      alertId,
      guardian.id,
      fix.latitude,
      fix.longitude,
    );
  }

  Future<void> _respondToAlert(GuardianAlert alert, bool accept) async {
    final guardian = _guardian;
    if (guardian == null || _alertBusyId != null) return;
    setState(() => _alertBusyId = alert.alertId);
    try {
      final ok = accept
          ? await _service.acceptGuardianAlert(alert.alertId, guardian.id)
          : await _service.declineGuardianAlert(alert.alertId, guardian.id);
      if (!mounted) return;
      if (!ok) {
        _snack('The response could not be sent. Check your internet and try again.');
        return;
      }
      await _refreshGuardianAlerts();
      if (accept) await _shareAlertLocation(alert.alertId);
    } finally {
      if (mounted) setState(() => _alertBusyId = null);
    }
  }

  Future<void> _sendPresetMessage(GuardianAlert alert, String key) async {
    final guardian = _guardian;
    if (guardian == null || _alertBusyId != null) return;
    setState(() => _alertBusyId = alert.alertId);
    try {
      final ok = await _service.sendAlertMessage(
        alertId: alert.alertId,
        guardianId: guardian.id,
        key: key,
      );
      if (!mounted) return;
      if (!ok) {
        _snack('The message could not be sent. Check your internet and try again.');
        return;
      }
      await _refreshGuardianAlerts();
    } finally {
      if (mounted) setState(() => _alertBusyId = null);
    }
  }

  // --- Render ---

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: AppTheme.background,
      appBar: AppBar(title: const Text('Guardians')),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : _signedOut
              ? _signedOutCard()
              : SingleChildScrollView(
                  padding: const EdgeInsets.fromLTRB(20, 16, 20, 24),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      const Text('Emergency Contacts',
                          style: TextStyle(fontSize: 20, fontWeight: FontWeight.w700, color: AppTheme.textPrimary)),
                      const SizedBox(height: 8),
                      const Text(
                        'Pick who should be alerted when you trigger SOS. Selected contacts are attached to every SOS alert.',
                        style: TextStyle(fontSize: 13, color: AppTheme.textSecondary, height: 1.4),
                      ),
                      const SizedBox(height: 16),
                      _countCard(),
                      const SizedBox(height: 16),
                      _addContactCard(),
                      const SizedBox(height: 16),
                      if (_saved.isEmpty)
                        const Text('No emergency contacts saved yet — add one above.',
                            style: TextStyle(fontSize: 13, color: AppTheme.textSecondary))
                      else
                        ..._saved.map(_contactRow),
                      const SizedBox(height: 24),
                      const Text('Guardian network',
                          style: TextStyle(fontSize: 20, fontWeight: FontWeight.w700, color: AppTheme.textPrimary)),
                      const SizedBox(height: 8),
                      const Text(
                        'Become a verified Guardian — when someone near you sends an SOS, guardians on duty get the alert.',
                        style: TextStyle(fontSize: 13, color: AppTheme.textSecondary, height: 1.4),
                      ),
                      const SizedBox(height: 16),
                      _guardianSection(),
                      const SizedBox(height: 24),
                      const Text('Nearby guardians',
                          style: TextStyle(fontSize: 20, fontWeight: FontWeight.w700, color: AppTheme.textPrimary)),
                      const SizedBox(height: 8),
                      _nearbySection(),
                      if (_guardianAlerts != null && _guardianAlerts!.isNotEmpty) ...[
                        const SizedBox(height: 24),
                        const Text('Alerts for you',
                            style: TextStyle(fontSize: 20, fontWeight: FontWeight.w700, color: AppTheme.textPrimary)),
                        const SizedBox(height: 8),
                        ..._guardianAlerts!.map(_guardianAlertRow),
                      ],
                    ],
                  ),
                ),
    );
  }

  Widget _signedOutCard() {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Card(
          color: AppTheme.surface,
          child: const Padding(
            padding: EdgeInsets.all(24),
            child: Text('Sign in needed — sign in again to choose and save your SOS contacts.',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 13, color: AppTheme.textSecondary, height: 1.4)),
          ),
        ),
      ),
    );
  }

  Widget _countCard() {
    final n = _ticked.length;
    return Card(
      color: AppTheme.surface,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Row(
          children: [
            const Icon(Icons.people, size: 20, color: AppTheme.primary),
            const SizedBox(width: 12),
            Expanded(
              child: Text('$n contact${n == 1 ? '' : 's'} will receive your SOS',
                  style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
            ),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
              decoration: BoxDecoration(
                color: n > 0 ? AppTheme.successContainer : AppTheme.warningContainer,
                borderRadius: BorderRadius.circular(20),
              ),
              child: Text(n > 0 ? 'Armed' : 'Empty',
                  style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      color: n > 0 ? AppTheme.success : AppTheme.warning)),
            ),
          ],
        ),
      ),
    );
  }

  Widget _addContactCard() {
    return Card(
      color: AppTheme.surface,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text('Add a contact',
                style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
            const SizedBox(height: 12),
            TextField(
              controller: _addName,
              decoration: const InputDecoration(hintText: 'Name'),
              textCapitalization: TextCapitalization.words,
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _addPhone,
              decoration: const InputDecoration(hintText: 'Phone number'),
              keyboardType: TextInputType.phone,
            ),
            const SizedBox(height: 12),
            SizedBox(
              width: double.infinity,
              child: ElevatedButton(
                onPressed: _savingContact ? null : _addContact,
                child: _savingContact
                    ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                    : const Text('Add contact'),
              ),
            ),
            const SizedBox(height: 8),
            const Text('No address-book picker in this build — type the name and number.',
                style: TextStyle(fontSize: 11, color: AppTheme.textSecondary)),
          ],
        ),
      ),
    );
  }

  Widget _contactRow(SavedContact contact) {
    final ticked = _ticked.contains(contact.id);
    return Card(
      color: ticked ? AppTheme.surfaceRaised : AppTheme.surface,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
        child: Row(
          children: [
            Checkbox(
              value: ticked,
              onChanged: (v) => _toggleContact(contact.id, v ?? false),
              activeColor: AppTheme.primary,
            ),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(contact.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                  const SizedBox(height: 2),
                  Text(contact.phone, style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
                ],
              ),
            ),
            Icon(
              ticked ? Icons.shield : Icons.shield_outlined,
              size: 18,
              color: ticked ? AppTheme.success : AppTheme.textSecondary,
            ),
            IconButton(
              icon: const Icon(Icons.delete_outline, size: 20, color: AppTheme.textSecondary),
              tooltip: 'Remove contact',
              onPressed: () => _removeContact(contact),
            ),
          ],
        ),
      ),
    );
  }

  Widget _guardianSection() {
    final g = _guardian;
    if (g == null) {
      return Card(
        color: AppTheme.surface,
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text('Become a Guardian',
                  style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
              const SizedBox(height: 12),
              TextField(
                controller: _guardianName,
                decoration: const InputDecoration(hintText: 'Your name'),
                textCapitalization: TextCapitalization.words,
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _guardianPhone,
                decoration: const InputDecoration(hintText: 'Your phone number'),
                keyboardType: TextInputType.phone,
              ),
              const SizedBox(height: 10),
              DropdownButtonFormField<String>(
                initialValue: _role,
                decoration: const InputDecoration(),
                items: guardianRoles
                    .map((r) => DropdownMenuItem(value: r, child: Text(guardianRoleLabels[r]!)))
                    .toList(),
                onChanged: (v) {
                  if (v != null) setState(() => _role = v);
                },
              ),
              if (_guardianError != null) ...[
                const SizedBox(height: 10),
                Text(_guardianError!, style: const TextStyle(fontSize: 12, color: AppTheme.sosRed, height: 1.4)),
              ],
              const SizedBox(height: 12),
              SizedBox(
                width: double.infinity,
                child: ElevatedButton(
                  onPressed: _guardianBusy ? null : _registerGuardian,
                  child: const Text('Become a Guardian'),
                ),
              ),
            ],
          ),
        ),
      );
    }
    if (g.state == 'pending') {
      return Card(
        color: AppTheme.surface,
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  const Icon(Icons.shield, size: 20, color: AppTheme.primary),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text('${g.name} · ${guardianRoleLabels[g.role] ?? g.role}',
                        style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                  ),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    decoration: BoxDecoration(
                      color: AppTheme.warningContainer,
                      borderRadius: BorderRadius.circular(20),
                    ),
                    child: const Text('Verifying',
                        style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: AppTheme.warning)),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              Text(
                _codeSent
                    ? 'We sent a 6-digit code to ${g.phone}. Enter it below — it expires in 10 minutes.'
                    : 'We will send a 6-digit code to ${g.phone}. Enter it below to prove this number is yours.',
                style: const TextStyle(fontSize: 13, color: AppTheme.textSecondary, height: 1.4),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _code,
                decoration: const InputDecoration(hintText: '6-digit code'),
                keyboardType: TextInputType.number,
                maxLength: 6,
              ),
              if (_guardianError != null) ...[
                const SizedBox(height: 10),
                Text(_guardianError!, style: const TextStyle(fontSize: 12, color: AppTheme.sosRed, height: 1.4)),
              ],
              const SizedBox(height: 12),
              Row(
                children: [
                  Expanded(
                    child: OutlinedButton(
                      onPressed: _guardianBusy ? null : _requestCode,
                      child: Text(_codeRequested ? 'Resend code' : 'Send code'),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: ElevatedButton(
                      onPressed: _guardianBusy ? null : _verifyCode,
                      child: const Text('Verify'),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      );
    }
    // Verified — availability toggle.
    return Card(
      color: AppTheme.surface,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const Icon(Icons.shield, size: 20, color: AppTheme.primary),
                const SizedBox(width: 10),
                Expanded(
                  child: Text('${g.name} · ${guardianRoleLabels[g.role] ?? g.role}',
                      style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                  decoration: BoxDecoration(
                    color: g.available ? AppTheme.successContainer : AppTheme.surfaceRaised,
                    borderRadius: BorderRadius.circular(20),
                  ),
                  child: Text(g.available ? 'On duty' : 'Off duty',
                      style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                          color: g.available ? AppTheme.success : AppTheme.textSecondary)),
                ),
              ],
            ),
            const SizedBox(height: 12),
            Text(
              g.available
                  ? 'You are on duty. Nearby SOS alerts will reach this phone, and your location is shared while on duty.'
                  : 'You are verified. Turn availability on to receive nearby SOS alerts.',
              style: const TextStyle(fontSize: 13, color: AppTheme.textSecondary, height: 1.4),
            ),
            const SizedBox(height: 12),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Text(g.available ? 'On duty' : 'Off duty',
                    style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                Switch(
                  value: g.available,
                  onChanged: _guardianBusy ? null : _toggleAvailability,
                  activeThumbColor: AppTheme.primary,
                ),
              ],
            ),
            const SizedBox(height: 8),
            const Text('There is no way to delete a guardian record — turn availability off to stop receiving alerts.',
                style: TextStyle(fontSize: 11, color: AppTheme.textSecondary)),
          ],
        ),
      ),
    );
  }

  Widget _nearbySection() {
    if (_activeAlertId == null) {
      return const Text('Nearby guardians appear here while an SOS alert is active.',
          style: TextStyle(fontSize: 13, color: AppTheme.textSecondary, height: 1.4));
    }
    final nearby = _nearby;
    if (nearby == null) {
      return const Text('Could not load nearby guardians — check the connection.',
          style: TextStyle(fontSize: 13, color: AppTheme.textSecondary, height: 1.4));
    }
    if (nearby.isEmpty) {
      return const Text('No guardians nearby right now.',
          style: TextStyle(fontSize: 13, color: AppTheme.textSecondary, height: 1.4));
    }
    return Column(
      children: nearby.map((g) {
        return Card(
          color: AppTheme.surface,
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Row(
              children: [
                Container(
                  width: 10,
                  height: 10,
                  decoration: BoxDecoration(
                    color: g.available ? AppTheme.success : AppTheme.textSecondary,
                    shape: BoxShape.circle,
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(g.name,
                          style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                      const SizedBox(height: 2),
                      Text('${guardianRoleLabels[g.role] ?? g.role} · ${g.distanceKm.toStringAsFixed(1)} km',
                          style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
                    ],
                  ),
                ),
                Text(g.available ? 'On duty' : 'Off duty',
                    style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: g.available ? AppTheme.success : AppTheme.textSecondary)),
              ],
            ),
          ),
        );
      }).toList(),
    );
  }

  Widget _guardianAlertRow(GuardianAlert alert) {
    final busy = _alertBusyId == alert.alertId;
    final notified = alert.responseState == null ||
        alert.responseState == 'notified';
    final accepted = alert.responseState == 'accepted';
    return Card(
      color: AppTheme.surface,
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const Icon(Icons.warning_amber_rounded, size: 20, color: AppTheme.sosRed),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('Alert ${alert.alertId.length > 8 ? alert.alertId.substring(0, 8) : alert.alertId}… · ${alert.state}',
                          style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                      const SizedBox(height: 2),
                      Text(
                        'Your response: ${alert.responseState ?? 'notified'}'
                        '${alert.distanceKm != null ? ' · ${alert.distanceKm!.toStringAsFixed(1)} km away' : ''}',
                        style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary),
                      ),
                    ],
                  ),
                ),
              ],
            ),
            if (notified) ...[
              const SizedBox(height: 12),
              Row(
                children: [
                  Expanded(
                    child: ElevatedButton(
                      onPressed: busy ? null : () => _respondToAlert(alert, true),
                      child: const Text("I'm coming"),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: OutlinedButton(
                      onPressed: busy ? null : () => _respondToAlert(alert, false),
                      child: const Text("Can't come"),
                    ),
                  ),
                ],
              ),
            ],
            if (accepted) ...[
              const SizedBox(height: 12),
              const Text(
                'Send the victim a message:',
                style: TextStyle(fontSize: 12, color: AppTheme.textSecondary),
              ),
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: guardianPresetMessages.map((preset) {
                  return ActionChip(
                    label: Text(preset.label),
                    onPressed: busy
                        ? null
                        : () => _sendPresetMessage(alert, preset.key),
                  );
                }).toList(),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
