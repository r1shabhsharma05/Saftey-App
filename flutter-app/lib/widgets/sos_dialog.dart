// SOS confirmation dialog — the button asks first: a live SOS goes
// to family, guardians and SafeLife at once, and one tap used to
// fire it with no way back. The dialog names the recipients so the
// tap is informed.
import 'package:flutter/material.dart';

import '../services/sos_service.dart';
import '../theme.dart';

class SosDialog {
  /// Returns true when the user confirmed the SOS.
  static Future<bool> show(BuildContext context, List<EmergencyContact> recipients) async {
    final names = recipients.map((c) => c.name.isNotEmpty ? c.name : c.phone).join(', ');
    final result = await showDialog<bool>(
      context: context,
      barrierDismissible: true,
      builder: (context) => AlertDialog(
        backgroundColor: AppTheme.surfaceRaised,
        title: const Text('Send SOS alert?', style: TextStyle(color: AppTheme.textPrimary)),
        content: Text(
          recipients.isNotEmpty
              ? 'This sends a live SOS to SafeLife, nearby guardians and your emergency contacts ($names), with your live location.'
              : 'No emergency contacts saved — the alert still goes to SafeLife and nearby guardians. Add contacts in the Guardians tab so family gets it too.',
          style: const TextStyle(color: AppTheme.textSecondary),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('Cancel'),
          ),
          TextButton(
            onPressed: () => Navigator.of(context).pop(true),
            style: TextButton.styleFrom(foregroundColor: AppTheme.sosRed),
            child: const Text('Send SOS'),
          ),
        ],
      ),
    );
    return result ?? false;
  }
}
