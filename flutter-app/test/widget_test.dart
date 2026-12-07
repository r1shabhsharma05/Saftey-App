// Widget smoke test — pumps ConfigErrorApp directly. The real
// SafeLifeApp needs a live Supabase init (network + anon key), so
// it is deliberately NOT pumped here: no keys, no network in tests.
import 'package:flutter_test/flutter_test.dart';
import 'package:safelife/main.dart';

void main() {
  testWidgets('ConfigErrorApp shows the startup failure message',
      (tester) async {
    await tester.pumpWidget(
      const ConfigErrorApp(message: 'SUPABASE_ANON_KEY is not set'),
    );
    expect(find.textContaining('SafeLife could not start'), findsOneWidget);
    expect(find.textContaining('SUPABASE_ANON_KEY is not set'), findsOneWidget);
  });
}
