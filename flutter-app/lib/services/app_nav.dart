// App-level navigation outbox — the one way a screen asks MainTabs
// to switch tabs. MainTabs (lib/main.dart) listens to AppNav.tabIndex
// and switches; MapScreen listens too, to consume a pending SOS
// destination when the map tab opens.
//
// SOS→map flow spec: after an SOS succeeds, the map tab opens with
// the nearest safe place selected, so the user sees where to run.
import 'package:flutter/foundation.dart';

import '../models/safe_place.dart';

class AppNav {
  /// Tab index MainTabs should show. 0 home, 1 map, 2 guardians, 3 profile.
  static final ValueNotifier<int> tabIndex = ValueNotifier<int>(0);

  /// Nearest safe place the map should select when it opens after an SOS.
  /// Consumed (set to null) by MapScreen once it has centred on it.
  static SafePlace? pendingSosDestination;

  static void requestMapAfterSos(SafePlace nearest) {
    pendingSosDestination = nearest;
    tabIndex.value = 1;
  }

  /// Take the pending SOS destination, clearing it so a stale one
  /// can never re-route a later visit to the map tab.
  static SafePlace? takePendingSosDestination() {
    final destination = pendingSosDestination;
    pendingSosDestination = null;
    return destination;
  }

  static void goToTab(int index) {
    tabIndex.value = index;
  }
}
