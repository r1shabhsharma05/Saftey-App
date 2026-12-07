// D2: after launching Google re-auth, freshness must be checked
// only once the OAuth round-trip has delivered a session —
// reading currentUser synchronously always sees the stale one.
// waitForFreshSession waits for the signedIn event (with a
// timeout) instead.
import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import 'package:safelife/services/supabase_service.dart';

// Broadcast, like the real onAuthStateChange stream: closing a
// never-listened single-subscription controller hangs, and the
// already-fresh test never subscribes.
User _user({required Duration lastSignInAgo}) => User(
      id: 'user-1',
      appMetadata: {},
      userMetadata: {},
      aud: 'authenticated',
      createdAt: '2026-01-01T00:00:00Z',
      lastSignInAt:
          DateTime.now().subtract(lastSignInAgo).toUtc().toIso8601String(),
    );

Session _session(User user) =>
    Session(accessToken: 'a', tokenType: 'bearer', user: user);

void main() {
  test('already-fresh current user returns immediately, no wait', () async {
    final fresh = _user(lastSignInAgo: const Duration(minutes: 1));
    final states = StreamController<AuthState>.broadcast();
    addTearDown(states.close);
    final user = await SupabaseService.waitForFreshSession(
      authStates: states.stream,
      currentUser: () => fresh,
    );
    expect(user, same(fresh));
  });

  test('freshness is checked only after the signedIn event fires', () async {
    final fresh = _user(lastSignInAgo: const Duration(seconds: 5));
    final states = StreamController<AuthState>.broadcast();
    addTearDown(states.close);
    // The round-trip lands after the wait starts — the pre-event
    // user is stale, the event's user is fresh.
    final waiting = SupabaseService.waitForFreshSession(
      timeout: const Duration(seconds: 5),
      authStates: states.stream,
      currentUser: () => _user(lastSignInAgo: const Duration(hours: 2)),
    );
    await Future<void>.delayed(const Duration(milliseconds: 10));
    states.add(AuthState(AuthChangeEvent.signedIn, _session(fresh)));
    expect(await waiting, same(fresh));
  });

  test('no round-trip within the timeout returns null', () async {
    final states = StreamController<AuthState>.broadcast();
    addTearDown(states.close);
    final user = await SupabaseService.waitForFreshSession(
      timeout: const Duration(milliseconds: 50),
      authStates: states.stream,
      currentUser: () => null,
    );
    expect(user, isNull);
  });

  test('signedIn with a stale user settles null without burning the timeout',
      () async {
    final states = StreamController<AuthState>.broadcast();
    addTearDown(states.close);
    final stopwatch = Stopwatch()..start();
    final waiting = SupabaseService.waitForFreshSession(
      timeout: const Duration(seconds: 30),
      authStates: states.stream,
      currentUser: () => null,
    );
    await Future<void>.delayed(const Duration(milliseconds: 10));
    states.add(
      AuthState(
        AuthChangeEvent.signedIn,
        _session(_user(lastSignInAgo: const Duration(hours: 2))),
      ),
    );
    expect(await waiting, isNull);
    expect(stopwatch.elapsed, lessThan(const Duration(seconds: 5)));
  });

  test('non-sign-in events are ignored', () async {
    final fresh = _user(lastSignInAgo: const Duration(seconds: 5));
    final states = StreamController<AuthState>.broadcast();
    addTearDown(states.close);
    final waiting = SupabaseService.waitForFreshSession(
      timeout: const Duration(milliseconds: 50),
      authStates: states.stream,
      currentUser: () => null,
    );
    await Future<void>.delayed(const Duration(milliseconds: 10));
    states.add(AuthState(AuthChangeEvent.tokenRefreshed, _session(fresh)));
    expect(await waiting, isNull);
  });
}
