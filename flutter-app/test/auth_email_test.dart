// Unit tests for phoneToAuthEmail — the phone → synthetic Supabase
// email derivation shared by register and login.
import 'package:flutter_test/flutter_test.dart';
import 'package:safelife/services/supabase_service.dart';

void main() {
  test('E.164 with + and spaces reduces to digits', () {
    expect(
      phoneToAuthEmail('+91 98765 43210'),
      '919876543210@phone.safelife.app',
    );
  });

  test('plain digits pass through unchanged', () {
    expect(
      phoneToAuthEmail('9876543210'),
      '9876543210@phone.safelife.app',
    );
  });

  test('dashes and brackets are stripped', () {
    expect(
      phoneToAuthEmail('+1 (555) 123-4567'),
      '15551234567@phone.safelife.app',
    );
  });

  test('same number in different formats gives the same email', () {
    expect(
      phoneToAuthEmail('+91 98765 43210'),
      phoneToAuthEmail('919876543210'),
    );
  });
}
