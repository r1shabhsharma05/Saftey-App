// Safe-place model — mirrors Backend/services/placesPrediction.js
// and utils/safeMapPlaces.ts: {id, lat, lng, name, category, type,
// openNow, distanceKm, walkMinutes}. walkMinutes is straight-line
// distance at 80 m/min (backend rule); road figures come from
// /route, never from this model.
import 'package:flutter/material.dart';

enum PlaceCategory { police, hospital, crowd, university, hostel, other }

PlaceCategory categoryFromString(String? raw) {
  switch (raw) {
    case 'police':
      return PlaceCategory.police;
    case 'hospital':
      return PlaceCategory.hospital;
    case 'university':
      return PlaceCategory.university;
    case 'hostel':
      return PlaceCategory.hostel;
    case 'crowd':
      return PlaceCategory.crowd;
    default:
      return PlaceCategory.other;
  }
}

/// Marker colours — identical to the Expo map (safe-map.js): police
/// blue, hospital red, crowd amber, university green, hostel purple,
/// other grey.
Color placeColor(PlaceCategory category) {
  switch (category) {
    case PlaceCategory.police:
      return const Color(0xFF3B82F6);
    case PlaceCategory.hospital:
      return const Color(0xFFEF4444);
    case PlaceCategory.crowd:
      return const Color(0xFFF59E0B);
    case PlaceCategory.university:
      return const Color(0xFF22C55E);
    case PlaceCategory.hostel:
      return const Color(0xFFA855F7);
    case PlaceCategory.other:
      return const Color(0xFF64748B);
  }
}

class SafePlace {
  final String id;
  final double lat;
  final double lng;
  final String name;
  final PlaceCategory category;
  final double? distanceKm;
  final int? walkMinutes;
  final bool? openNow;

  const SafePlace({
    required this.id,
    required this.lat,
    required this.lng,
    required this.name,
    required this.category,
    this.distanceKm,
    this.walkMinutes,
    this.openNow,
  });

  factory SafePlace.fromPredictJson(Map<String, dynamic> json) {
    final lat = (json['lat'] as num?)?.toDouble();
    final lng = (json['lng'] as num?)?.toDouble();
    if (lat == null || lng == null) {
      throw const FormatException('SafePlace without coordinates');
    }
    final rawCategory = json['category'] as String?;
    final rawType = json['type'] as String?;
    // Backend sends category police/hospital/other; type carries the
    // Google type (police/hospital/fire_station/pharmacy).
    final category = categoryFromString(rawCategory) == PlaceCategory.other
        ? categoryFromString(rawType)
        : categoryFromString(rawCategory);
    return SafePlace(
      id: json['id']?.toString() ?? '$lat,$lng',
      lat: lat,
      lng: lng,
      name: (json['name'] as String?)?.trim().isNotEmpty == true
          ? (json['name'] as String).trim()
          : category.name.toUpperCase(),
      category: category,
      distanceKm: (json['distanceKm'] as num?)?.toDouble(),
      walkMinutes: (json['walkMinutes'] as num?)?.toInt(),
      openNow: json['openNow'] as bool?,
    );
  }

  /// Overpass-shaped element from GET /safe-places (see safePlaces.js):
  /// {type, id, lat, lon, tags:{name, amenity}, distanceKm?}.
  factory SafePlace.fromOverpassJson(Map<String, dynamic> json) {
    final lat = (json['lat'] as num?)?.toDouble();
    final lon = (json['lon'] as num?)?.toDouble();
    if (lat == null || lon == null) {
      throw const FormatException('Overpass element without coordinates');
    }
    final tags = json['tags'] as Map<String, dynamic>? ?? {};
    final amenity = (tags['amenity'] as String?) ?? '';
    final tourism = (tags['tourism'] as String?) ?? '';
    final shop = (tags['shop'] as String?) ?? '';
    final name = ((tags['name'] as String?) ?? '').trim();
    var category = PlaceCategory.other;
    if (amenity.contains('police')) {
      category = PlaceCategory.police;
    } else if (amenity.contains('hospital') || amenity.contains('clinic')) {
      category = PlaceCategory.hospital;
    } else if (amenity.contains('university') || amenity.contains('college')) {
      category = PlaceCategory.university;
    } else if (tourism.contains('hostel') || name.toLowerCase().contains('hostel')) {
      category = PlaceCategory.hostel;
    } else if (amenity.contains('mall') ||
        amenity.contains('cafe') ||
        amenity.contains('bank') ||
        amenity.contains('pharmacy') ||
        shop.isNotEmpty) {
      category = PlaceCategory.crowd;
    }
    return SafePlace(
      id: json['id']?.toString() ?? '$lat,$lon',
      lat: lat,
      lng: lon,
      name: name.isNotEmpty ? name : category.name.toUpperCase(),
      category: category,
      distanceKm: (json['distanceKm'] as num?)?.toDouble(),
    );
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'lat': lat,
        'lng': lng,
        'name': name,
        'category': category.name,
        'distanceKm': distanceKm,
        'walkMinutes': walkMinutes,
        'openNow': openNow,
      };

  factory SafePlace.fromJson(Map<String, dynamic> json) => SafePlace(
        id: json['id'] as String,
        lat: (json['lat'] as num).toDouble(),
        lng: (json['lng'] as num).toDouble(),
        name: json['name'] as String,
        category: categoryFromString(json['category'] as String?),
        distanceKm: (json['distanceKm'] as num?)?.toDouble(),
        walkMinutes: (json['walkMinutes'] as num?)?.toInt(),
        openNow: json['openNow'] as bool?,
      );
}
