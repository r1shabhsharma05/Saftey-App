// Onboarding — 3-slide carousel. Copy and flow from
// mobile-app/app/onboarding.tsx: arrow advances the carousel, on
// the last slide it finishes; Skip finishes at once. The finish
// callback marks onboarding done (RootGate persists it).
import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../theme.dart';

const _privacyUrl = 'https://landing-rosy-delta-55.vercel.app/privacy.html';
const _termsUrl = 'https://landing-rosy-delta-55.vercel.app/terms.html';

class _Slide {
  const _Slide({
    required this.kicker,
    required this.line1,
    required this.accent,
    required this.line2,
    required this.meta,
    required this.avatars,
  });
  final String kicker;
  final String line1;
  final String accent;
  final String line2;
  final String meta;
  final bool avatars;
}

const _slides = [
  _Slide(
    kicker: 'STAY PROTECTED',
    line1: 'Safety in',
    accent: 'Every',
    line2: ' Moment',
    meta: '24/7\nGuardian network',
    avatars: true,
  ),
  _Slide(
    kicker: 'ONE-TAP SOS',
    line1: 'Help in',
    accent: 'One Tap',
    line2: '',
    meta: 'Emergency contacts + nearby\nguardians get your live location',
    avatars: false,
  ),
  _Slide(
    kicker: 'SAFE PLACES NEAR YOU',
    line1: 'Safe places',
    accent: 'Near You',
    line2: '',
    meta: 'Police, hospitals, crowded hubs from map data\nYou choose where to go — we show the route',
    avatars: false,
  ),
];

class OnboardingScreen extends StatefulWidget {
  final Future<void> Function() onDone;

  const OnboardingScreen({super.key, required this.onDone});

  @override
  State<OnboardingScreen> createState() => _OnboardingScreenState();
}

class _OnboardingScreenState extends State<OnboardingScreen> {
  final _pageController = PageController();
  int _slide = 0;

  @override
  void dispose() {
    _pageController.dispose();
    super.dispose();
  }

  void _goNext() {
    if (_slide < _slides.length - 1) {
      _pageController.nextPage(
        duration: const Duration(milliseconds: 300),
        curve: Curves.easeOut,
      );
    } else {
      widget.onDone();
    }
  }

  Future<void> _openLegal(String url) async {
    final uri = Uri.parse(url);
    if (await canLaunchUrl(uri)) await launchUrl(uri);
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 28, vertical: 24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              // Top-left brand.
              const Row(
                children: [
                  Icon(Icons.shield_outlined, size: 26, color: Colors.white),
                  SizedBox(width: 10),
                  Text(
                    'SafeLife AI',
                    style: TextStyle(
                      color: Colors.white,
                      fontSize: 22,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 36),
              // Protection orb visual.
              Expanded(
                child: Center(
                  child: Container(
                    width: 260,
                    height: 260,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      gradient: RadialGradient(
                        colors: [
                          const Color(0xFF7CC4FF).withValues(alpha: 0.55),
                          AppTheme.primary.withValues(alpha: 0.08),
                        ],
                      ),
                      boxShadow: [
                        BoxShadow(
                          color: const Color(0xFF7CC4FF).withValues(alpha: 0.5),
                          blurRadius: 60,
                        ),
                      ],
                    ),
                    child: Center(
                      child: Container(
                        width: 160,
                        height: 160,
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          color: const Color(0x8C0A1E46),
                          border: Border.all(
                            color: Colors.white.withValues(alpha: 0.25),
                          ),
                        ),
                        child: const Icon(
                          Icons.shield_outlined,
                          size: 100,
                          color: Colors.white,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              // Copy — carousel slide.
              SizedBox(
                height: 190,
                child: PageView.builder(
                  controller: _pageController,
                  itemCount: _slides.length,
                  onPageChanged: (i) => setState(() => _slide = i),
                  itemBuilder: (context, i) {
                    final s = _slides[i];
                    return Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          s.kicker,
                          style: const TextStyle(
                            color: AppTheme.textSecondary,
                            fontSize: 12,
                            letterSpacing: 3,
                          ),
                        ),
                        const SizedBox(height: 12),
                        Text.rich(
                          TextSpan(
                            style: const TextStyle(
                              color: Colors.white,
                              fontSize: 40,
                              height: 1.15,
                              fontWeight: FontWeight.w700,
                            ),
                            children: [
                              TextSpan(text: '${s.line1}\n'),
                              TextSpan(
                                text: s.accent,
                                style: const TextStyle(
                                  color: AppTheme.primary,
                                ),
                              ),
                              TextSpan(text: s.line2),
                            ],
                          ),
                        ),
                        const SizedBox(height: 22),
                        Row(
                          children: [
                            if (s.avatars)
                              const Row(
                                children: [
                                  CircleAvatar(
                                    radius: 17,
                                    backgroundColor: Color(0xFF4A9EFF),
                                    child: Icon(
                                      Icons.person,
                                      size: 14,
                                      color: Colors.white,
                                    ),
                                  ),
                                  SizedBox(width: 4),
                                  CircleAvatar(
                                    radius: 17,
                                    backgroundColor: AppTheme.primary,
                                    child: Icon(
                                      Icons.person,
                                      size: 14,
                                      color: Colors.white,
                                    ),
                                  ),
                                  SizedBox(width: 4),
                                  CircleAvatar(
                                    radius: 17,
                                    backgroundColor: Color(0xFF7CC4FF),
                                    child: Icon(
                                      Icons.person,
                                      size: 14,
                                      color: Colors.white,
                                    ),
                                  ),
                                  SizedBox(width: 14),
                                ],
                              ),
                            Flexible(
                              child: Text(
                                s.meta,
                                style: const TextStyle(
                                  color: AppTheme.textSecondary,
                                  fontSize: 13,
                                  height: 1.3,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ],
                    );
                  },
                ),
              ),
              const SizedBox(height: 24),
              // Dots — tappable.
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  for (var i = 0; i < _slides.length; i++)
                    GestureDetector(
                      onTap: () => _pageController.animateToPage(
                        i,
                        duration: const Duration(milliseconds: 300),
                        curve: Curves.easeOut,
                      ),
                      child: Container(
                        width: i == _slide ? 24 : 8,
                        height: 8,
                        margin: const EdgeInsets.symmetric(horizontal: 4),
                        decoration: BoxDecoration(
                          borderRadius: BorderRadius.circular(4),
                          color: i == _slide
                              ? AppTheme.primary
                              : Colors.white.withValues(alpha: 0.3),
                        ),
                      ),
                    ),
                ],
              ),
              const SizedBox(height: 24),
              // Bottom actions.
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  TextButton(
                    onPressed: () => widget.onDone(),
                    child: const Text(
                      'Skip',
                      style: TextStyle(
                        color: AppTheme.textSecondary,
                        fontSize: 16,
                      ),
                    ),
                  ),
                  FilledButton(
                    onPressed: _goNext,
                    style: FilledButton.styleFrom(
                      shape: const CircleBorder(),
                      padding: const EdgeInsets.all(20),
                      backgroundColor: AppTheme.primary,
                      foregroundColor: Colors.white,
                    ),
                    child: const Icon(Icons.arrow_forward, size: 26),
                  ),
                ],
              ),
              const SizedBox(height: 16),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  TextButton(
                    onPressed: () => _openLegal(_termsUrl),
                    child: const Text(
                      'Terms of Service',
                      style: TextStyle(
                        color: Color(0xFF71717A),
                        fontSize: 12,
                        decoration: TextDecoration.underline,
                      ),
                    ),
                  ),
                  const Text(
                    ' | ',
                    style: TextStyle(color: Color(0xFF71717A), fontSize: 12),
                  ),
                  TextButton(
                    onPressed: () => _openLegal(_privacyUrl),
                    child: const Text(
                      'Privacy Policy',
                      style: TextStyle(
                        color: Color(0xFF71717A),
                        fontSize: 12,
                        decoration: TextDecoration.underline,
                      ),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
