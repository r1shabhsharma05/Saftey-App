// Journey Guardian card — port of components/JourneyCard.tsx.
// Two states, one component: idle (pick a destination + ETA, start
// the trip) and active (live trip: destination, ETA, distance left,
// share / arrived / cancel, plus the server's "Sab theek hai?"
// check-in prompt). The screen owns the journey state and the server
// calls; this card only renders and reports taps.
//
// The destination picker lists nearby safe places only — a
// free-form destination is a later polish item, not this scope.
// The whole idle body starts the journey (round-8 retest rule);
// the chips and the Start button keep their own handlers and win on
// their own areas.
import 'package:flutter/material.dart';

import '../models/journey.dart';
import '../models/safe_place.dart';
import '../theme.dart';

// One line per watch reason, in the traveller's own words (JourneyCard.tsx).
const _checkInCopy = {
  'deviated': "You're off your route.",
  'stopped': "You haven't moved in a while.",
  'overdue': "You're past your expected arrival time.",
};

String _formatDistanceLeft(double? m) {
  if (m == null || !m.isFinite) return '—';
  return m > 1000 ? '${(m / 1000).toStringAsFixed(1)} km left' : '${m.round()} m left';
}

String _formatUpdated(String? iso) {
  if (iso == null) return 'No update yet';
  final at = DateTime.tryParse(iso);
  if (at == null) return 'No update yet';
  final secs = DateTime.now().difference(at).inSeconds;
  if (secs < 0) return 'Updated just now';
  if (secs < 60) return 'Updated ${secs}s ago';
  return 'Updated ${secs ~/ 60} min ago';
}

class JourneyCard extends StatefulWidget {
  /// Ranked nearby safe places — the top 5 are offered as destinations.
  final List<SafePlace> places;
  final Journey? journey;
  final double? distanceRemainingM;
  final bool busy;
  final bool checkInBusy;
  final void Function(SafePlace place, int etaMinutes) onStart;
  final VoidCallback onShare;
  final VoidCallback onArrived;
  final VoidCallback onCancel;
  final void Function(bool ok) onCheckIn;

  const JourneyCard({
    super.key,
    required this.places,
    required this.journey,
    required this.distanceRemainingM,
    required this.busy,
    required this.checkInBusy,
    required this.onStart,
    required this.onShare,
    required this.onArrived,
    required this.onCancel,
    required this.onCheckIn,
  });

  @override
  State<JourneyCard> createState() => _JourneyCardState();
}

class _JourneyCardState extends State<JourneyCard> {
  String? _selectedId;
  int _etaMinutes = 25;

  @override
  Widget build(BuildContext context) {
    final journey = widget.journey;
    return Card(
      color: AppTheme.surface,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const Icon(Icons.map_outlined, size: 20, color: AppTheme.primary),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      const Text('Journey guardian',
                          style: TextStyle(fontSize: 17, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                      Text(
                        journey != null
                            ? 'Your contacts can follow this trip live'
                            : 'Share a trip so contacts can follow you',
                        style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary),
                      ),
                    ],
                  ),
                ),
                if (journey != null)
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    decoration: BoxDecoration(
                      color: journey.overdue ? AppTheme.errorContainer : AppTheme.successContainer,
                      borderRadius: BorderRadius.circular(20),
                    ),
                    child: Text(
                      journey.overdue ? 'Overdue' : 'On the way',
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: journey.overdue ? AppTheme.sosRed : AppTheme.success,
                      ),
                    ),
                  ),
              ],
            ),
            const SizedBox(height: 12),
            if (journey != null) _activeBody(journey) else _idleBody(),
          ],
        ),
      ),
    );
  }

  Widget _activeBody(Journey journey) {
    final checkInDue = journey.checkInReason != null;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('→ ${journey.destLabel}',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
        const SizedBox(height: 8),
        Wrap(
          spacing: 12,
          children: [
            Text('ETA ${journey.etaLabel()}', style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
            Text(
              journey.overdue ? 'Overdue' : '${journey.minutesRemaining()} min left',
              style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary),
            ),
            Text(_formatDistanceLeft(widget.distanceRemainingM),
                style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
          ],
        ),
        const SizedBox(height: 4),
        Text(_formatUpdated(journey.locationAt),
            style: const TextStyle(fontSize: 11, color: AppTheme.textSecondary)),
        if (journey.overdue)
          const Padding(
            padding: EdgeInsets.only(top: 8),
            child: Text(
              'Past your ETA — if you are safe, tap Arrived so your contacts stop worrying.',
              style: TextStyle(fontSize: 12, color: AppTheme.sosRed, height: 1.4),
            ),
          ),
        if (checkInDue) ...[
          const SizedBox(height: 12),
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              border: Border.all(color: AppTheme.sosRed),
              color: AppTheme.errorContainer,
              borderRadius: BorderRadius.circular(12),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text('Sab theek hai?',
                    style: TextStyle(fontSize: 17, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                const SizedBox(height: 4),
                Text(
                  '${_checkInCopy[journey.checkInReason] ?? 'SafeLife needs to hear from you.'} Answer now — no answer in 5 minutes alerts your emergency contacts.',
                  style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary, height: 1.4),
                ),
                const SizedBox(height: 10),
                Row(
                  children: [
                    Expanded(
                      child: ElevatedButton(
                        onPressed: widget.checkInBusy ? null : () => widget.onCheckIn(true),
                        style: ElevatedButton.styleFrom(backgroundColor: AppTheme.primary),
                        child: const Text("I'm OK"),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: ElevatedButton(
                        onPressed: widget.checkInBusy ? null : () => widget.onCheckIn(false),
                        style: ElevatedButton.styleFrom(backgroundColor: AppTheme.sosRed),
                        child: const Text('I need help', style: TextStyle(color: Colors.white)),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ],
        const SizedBox(height: 12),
        Row(
          children: [
            Expanded(
              child: OutlinedButton(onPressed: widget.onShare, child: const Text('Share link')),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: ElevatedButton(
                onPressed: widget.busy ? null : widget.onArrived,
                child: const Text('I arrived'),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: OutlinedButton(onPressed: widget.busy ? null : widget.onCancel, child: const Text('Cancel')),
            ),
          ],
        ),
      ],
    );
  }

  Widget _idleBody() {
    // The tapped place stays pinned first until the user taps another
    // one — the selection is the user's tap, not the nearest place.
    final picked = _selectedId == null
        ? null
        : widget.places.where((p) => p.id == _selectedId).firstOrNull;
    final options = picked == null
        ? widget.places.take(5).toList()
        : [picked, ...widget.places.where((p) => p.id != picked.id)].take(5).toList();
    final selected = picked ?? (options.isNotEmpty ? options.first : null);
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: selected == null || widget.busy ? null : () => widget.onStart(selected, _etaMinutes),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Text('Destination', style: TextStyle(fontSize: 11, color: AppTheme.textSecondary)),
          const SizedBox(height: 8),
          if (options.isNotEmpty)
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(
                children: options.map((place) {
                  final isSelected = selected?.id == place.id;
                  return Padding(
                    padding: const EdgeInsets.only(right: 8),
                    child: GestureDetector(
                      onTap: () => setState(() => _selectedId = place.id),
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                        decoration: BoxDecoration(
                          color: isSelected ? AppTheme.primary.withValues(alpha: 0.15) : AppTheme.surfaceRaised,
                          border: Border.all(
                            color: isSelected ? AppTheme.primary : AppTheme.divider,
                          ),
                          borderRadius: BorderRadius.circular(12),
                        ),
                        child: Text(
                          place.name,
                          style: TextStyle(
                            fontSize: 12,
                            color: isSelected ? AppTheme.primary : AppTheme.textSecondary,
                            fontWeight: isSelected ? FontWeight.w600 : FontWeight.normal,
                          ),
                        ),
                      ),
                    ),
                  );
                }).toList(),
              ),
            )
          else
            const Text('No nearby safe places yet — the trip picker appears once places load.',
                style: TextStyle(fontSize: 12, color: AppTheme.textSecondary, height: 1.4)),
          const SizedBox(height: 12),
          const Text('Arrive in', style: TextStyle(fontSize: 11, color: AppTheme.textSecondary)),
          const SizedBox(height: 8),
          Row(
            children: journeyEtaOptions.map((mins) {
              final isSelected = _etaMinutes == mins;
              return Padding(
                padding: const EdgeInsets.only(right: 8),
                child: GestureDetector(
                  onTap: () => setState(() => _etaMinutes = mins),
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                    decoration: BoxDecoration(
                      color: isSelected ? AppTheme.primary.withValues(alpha: 0.15) : AppTheme.surfaceRaised,
                      border: Border.all(color: isSelected ? AppTheme.primary : AppTheme.divider),
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Text(
                      '$mins min',
                      style: TextStyle(
                        fontSize: 12,
                        color: isSelected ? AppTheme.primary : AppTheme.textSecondary,
                        fontWeight: isSelected ? FontWeight.w600 : FontWeight.normal,
                      ),
                    ),
                  ),
                ),
              );
            }).toList(),
          ),
          const SizedBox(height: 12),
          SizedBox(
            width: double.infinity,
            child: ElevatedButton.icon(
              onPressed: selected == null || widget.busy ? null : () => widget.onStart(selected, _etaMinutes),
              icon: const Icon(Icons.navigation, size: 16),
              label: const Text('Start journey'),
            ),
          ),
        ],
      ),
    );
  }
}
