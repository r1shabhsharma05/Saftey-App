// App-wide config — values come from --dart-define at build time.
// No real key ever lives in this file: local runs use the placeholders
// below, and the real anon key is injected by CI / the owner's secure
// flow at deploy time. The Supabase URL is public (it ships in the
// Flutter app too) so it has a real default; the anon key must be
// supplied or the app fails fast on startup instead of signing in
// against a stale key.
class AppConfig {
  static const backendUrl = String.fromEnvironment(
    'BACKEND_URL',
    defaultValue: 'https://safelife-backend-rish0000-dots-projects.vercel.app',
  );

  static const supabaseUrl = String.fromEnvironment(
    'SUPABASE_URL',
    defaultValue: 'https://xkfrsjtfbylhhrvibmxk.supabase.co',
  );

  static const supabaseAnonKey = String.fromEnvironment('SUPABASE_ANON_KEY');

  // The live backend refuses https only for local dev; production
  // builds must talk https. Fail fast instead of silently posting
  // SOS data over plaintext.
  static void validate() {
    if (!backendUrl.startsWith('https://')) {
      throw StateError(
        'BACKEND_URL must be https:// in production builds — got "$backendUrl".',
      );
    }
    if (supabaseAnonKey.isEmpty) {
      throw StateError(
        'SUPABASE_ANON_KEY is not set — pass --dart-define=SUPABASE_ANON_KEY=… '
        '(CI injects it from the owner\'s secure flow; never commit a key).',
      );
    }
  }
}
