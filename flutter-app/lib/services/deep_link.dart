// Deep links into the app — the safelifeai:// scheme.
//
// supabase_flutter already exchanges PKCE codes on auth links
// itself (its own AppLinks observer), so this service only routes:
// a safelifeai://reset-password link carries the user to the reset
// screen; anything else is left alone. The pending code is held
// here (not in prefs) because a reset link is single-use — a stale
// code must never survive a restart and unlock the screen.
import 'dart:async';

import 'package:app_links/app_links.dart';
import 'package:flutter/foundation.dart';

class DeepLinks {
  static final AppLinks _links = AppLinks();

  /// Code from a safelifeai://reset-password link, if one arrived.
  /// RootGate shows the reset screen while this is set; the screen
  /// clears it once the code has been exchanged (or rejected).
  static String? pendingResetCode;

  /// Bumped whenever a reset link arrives while the app is running,
  /// so RootGate rebuilds and routes to the reset screen.
  static final ValueNotifier<int> resetLinkArrived = ValueNotifier<int>(0);

  static StreamSubscription<Uri>? _sub;

  static bool _isResetLink(Uri uri) =>
      uri.scheme == 'safelifeai' && uri.host == 'reset-password';

  static void _handle(Uri? uri) {
    if (uri == null || !_isResetLink(uri)) return;
    final code = uri.queryParameters['code'];
    if (code == null || code.isEmpty) return;
    pendingResetCode = code;
    resetLinkArrived.value++;
  }

  /// Call once from main() before runApp. Best-effort: a link
  /// failure must never stop the app from starting.
  static Future<void> init() async {
    try {
      _handle(await _links.getInitialLink());
    } catch (_) {
      // No initial link (or the platform cannot give one yet).
    }
    try {
      _sub = _links.uriLinkStream.listen(_handle, onError: (_) {});
    } catch (_) {
      // Stream unavailable — initial-link handling above still ran.
    }
  }

  static void clearResetCode() {
    pendingResetCode = null;
  }

  static Future<void> dispose() async {
    await _sub?.cancel();
    _sub = null;
  }
}
