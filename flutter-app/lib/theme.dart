// Dark theme — the SafeLife look. The exact hex values are refined
// from the Expo app (mobile-app/app/(tabs)/index.tsx) by the home
// worker; the structure here (dark scaffold, card surface, cyan
// route accent, red SOS) is the contract every screen builds on.
import 'package:flutter/material.dart';

class AppTheme {
  static const background = Color(0xFF0A0A0F);
  static const surface = Color(0xFF17171F);
  static const surfaceRaised = Color(0xFF1F1F2A);
  static const primary = Color(0xFF22D3EE); // cyan — the route colour
  static const sosRed = Color(0xFFEF4444);
  static const textPrimary = Color(0xFFF4F4F5);
  static const textSecondary = Color(0xFFA1A1AA);
  static const divider = Color(0xFF27272A);

  // Expo home palette (mobile-app/app/(tabs)/index.tsx styles) —
  // additive only: the core values above are the shared contract
  // and stay untouched.
  static const deepBackground = Color(0xFF08111F); // home root
  static const cardBlue = Color(0xFF101C2D); // location / route cards
  static const coordBox = Color(0xFF0B1524); // lat/lng/battery boxes
  static const actionBox = Color(0xFF152238); // quick-action icon tiles
  static const sosButton = Color(0xFFD92F45); // SOS circle, no gradient
  static const eyebrow = Color(0xFF78DCE8); // "PERSONAL SAFETY" eyebrow
  static const titleText = Color(0xFFF7FAFF); // home headings
  static const subText = Color(0xFFA6B5C8); // home secondary text
  static const success = Color(0xFF30D158);
  static const warning = Color(0xFFFF9F0A);
  static const successContainer = Color(0x1F30D158);
  static const errorContainer = Color(0x1FFF453A);
  static const warningContainer = Color(0x1FFF9F0A);

  static ThemeData get dark {
    return ThemeData(
      brightness: Brightness.dark,
      scaffoldBackgroundColor: background,
      colorScheme: const ColorScheme.dark(
        primary: primary,
        secondary: primary,
        surface: surface,
        error: sosRed,
      ),
      appBarTheme: const AppBarTheme(
        backgroundColor: background,
        foregroundColor: textPrimary,
        elevation: 0,
      ),
      cardTheme: const CardThemeData(
        color: surface,
        elevation: 0,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.all(Radius.circular(16)),
        ),
      ),
      bottomNavigationBarTheme: const BottomNavigationBarThemeData(
        backgroundColor: background,
        selectedItemColor: primary,
        unselectedItemColor: textSecondary,
        type: BottomNavigationBarType.fixed,
        showUnselectedLabels: true,
      ),
      elevatedButtonTheme: ElevatedButtonThemeData(
        style: ElevatedButton.styleFrom(
          backgroundColor: primary,
          foregroundColor: Colors.black,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
          padding: const EdgeInsets.symmetric(vertical: 14, horizontal: 20),
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: surfaceRaised,
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(12),
          borderSide: BorderSide.none,
        ),
        hintStyle: const TextStyle(color: textSecondary),
      ),
      textTheme: const TextTheme(
        bodyMedium: TextStyle(color: textPrimary),
        bodyLarge: TextStyle(color: textPrimary),
        titleLarge: TextStyle(color: textPrimary, fontWeight: FontWeight.w700),
        titleMedium: TextStyle(color: textPrimary, fontWeight: FontWeight.w600),
      ),
    );
  }
}

/// OSIRIS map look — the map screen's tokens only, additive.
// Values read off the OSIRIS clone (osiris-clone
// src/lib/basemap/dark-matter.json: background #0e0e0e, CARTO Dark
// Matter style; src/components/GlobalStatusBar.tsx: near-black HUD,
// white 8% hairline borders, mono micro-text, #00E676 live dot).
// The basemap itself is CARTO's free dark_all raster — the same
// Dark Matter style OSIRIS renders, as raster tiles so flutter_map
// needs no vector style, no key, no billing.
class MapStyle {
  static const tileUrl =
      'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png';
  static const fallbackUrl = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  static const panel = Color(0xE60A0A0F); // #0a0a0f at 90% — HUD panels
  static const panelBorder = Color(0x14FFFFFF); // white at 8%
  static const live = Color(0xFF00E676); // OSIRIS "ONLINE" dot
  static const hudFontSize = 10.0;
}
