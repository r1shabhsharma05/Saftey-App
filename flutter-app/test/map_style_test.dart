// OSIRIS redesign pins — the map screen must use the CARTO Dark
// Matter basemap and the dark HUD tokens, and the redesign must not
// have touched the marker colours (logic, not look).
import 'package:flutter_test/flutter_test.dart';
import 'package:safelife/models/safe_place.dart';
import 'package:safelife/theme.dart';

void main() {
  group('MapStyle (OSIRIS / CARTO Dark Matter)', () {
    test('basemap is CARTO Dark Matter, OSM stays the fallback', () {
      expect(
        MapStyle.tileUrl,
        'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
      );
      expect(
        MapStyle.fallbackUrl,
        'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      );
    });

    test('panels are near-black and translucent with a hairline border', () {
      expect(MapStyle.panel.toARGB32(), 0xE60A0A0F);
      expect(MapStyle.panelBorder.toARGB32(), 0x14FFFFFF);
    });

    test('live dot is the OSIRIS green', () {
      expect(MapStyle.live.toARGB32(), 0xFF00E676);
    });
  });

  group('marker colours unchanged by the redesign', () {
    test('category colours match the Expo map', () {
      expect(placeColor(PlaceCategory.police).toARGB32(), 0xFF3B82F6);
      expect(placeColor(PlaceCategory.hospital).toARGB32(), 0xFFEF4444);
      expect(placeColor(PlaceCategory.crowd).toARGB32(), 0xFFF59E0B);
      expect(placeColor(PlaceCategory.university).toARGB32(), 0xFF22C55E);
      expect(placeColor(PlaceCategory.hostel).toARGB32(), 0xFFA855F7);
      expect(placeColor(PlaceCategory.other).toARGB32(), 0xFF64748B);
    });
  });
}
