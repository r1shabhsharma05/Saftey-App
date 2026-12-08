// Cloudflare Turnstile widget — bot check on the app's OTP
// request-code paths (signup + login). Port of
// mobile-app/components/TurnstileWidget.tsx: Turnstile's JS only
// runs in a browser, so the challenge renders inside a WebView
// pointed at a tiny inline HTML page that loads
// https://challenges.cloudflare.com/turnstile/v0/api.js and posts
// the solved token back via a JavaScript channel. The parent passes
// the token to AuthService (requestSignupCode / forgot-password /
// recordLoginFailed) and to Supabase sign-in as captchaToken.
//
// Config: --dart-define TURNSTILE_SITE_KEY (public site key, safe
// to ship). With no site key the widget renders a quiet notice and
// reports no token; the calls proceed token-less and the server
// decides (fail-open while TURNSTILE_SECRET_KEY is unset, hard 400
// once it is set). The widget alone enforces nothing. The WebView
// also needs the release APK to hold the INTERNET permission
// (android/app/src/main/AndroidManifest.xml) — without it the
// challenge script never loads and the widget errors after ~5 s.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:webview_flutter/webview_flutter.dart';

/// Site key, injected at build time. Empty default = unconfigured.
const String turnstileSiteKey = String.fromEnvironment('TURNSTILE_SITE_KEY');

/// Origin the widget page loads under. Turnstile site keys are
/// domain-scoped: the widget must render on a domain in the key's
/// allowlist, or render() fires the error callback. Inline HTML
/// has no origin of its own (about:blank), so load it under the
/// app's web domain — the login captcha was verified live there,
/// so this domain is allowlisted for this key. If the dashboard
/// allowlist ever changes, update this URL to match it.
const String _turnstileBaseUrl = 'https://safelife-ai.vercel.app/';

/// Handle the parent holds so it can reset the challenge after a
/// verified use — Turnstile tokens are single-use, so a spent token
/// must never be reused (M-03 in the Expo app).
class TurnstileController {
  VoidCallback? _reset;

  void reset() => _reset?.call();

  void _bind(VoidCallback reset) => _reset = reset;
}

String _buildHtml(String siteKey) => '''
<!DOCTYPE html>
<html><head><meta name="viewport" content="width=device-width, initial-scale=1" />
<style>html,body{margin:0;padding:0;background:transparent;display:flex;justify-content:center}</style>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer></script>
</head><body>
<div id="cf-turnstile"></div>
<script>
function post(msg){ window.ReactNativeWebView.postMessage(JSON.stringify(msg)); }
var renderAttempts = 0;
function renderWidget(){
  // Capped retry: the old code retried forever when the Turnstile
  // script never loaded. After ~25 tries (~5 s) give up and report
  // an error so the parent shows a clear state instead of spinning.
  if (!window.turnstile) {
    renderAttempts++;
    if (renderAttempts > 25) { post({ type: 'error' }); return; }
    setTimeout(renderWidget, 200);
    return;
  }
  window.turnstile.render('#cf-turnstile', {
    sitekey: ${jsonEncode(siteKey)},
    callback: function(token){ post({ type: 'token', token: token }); },
    'expired-callback': function(){ post({ type: 'expired' }); },
    'error-callback': function(){ post({ type: 'error' }); }
  });
}
renderWidget();
</script></body></html>''';

class TurnstileWidget extends StatefulWidget {
  /// Called with a fresh token when the challenge solves, and with
  /// null when the token expires / the widget errors — the parent
  /// must not reuse a nulled token.
  final ValueChanged<String?> onToken;
  final TurnstileController? controller;

  const TurnstileWidget({super.key, required this.onToken, this.controller});

  @override
  State<TurnstileWidget> createState() => _TurnstileWidgetState();
}

class _TurnstileWidgetState extends State<TurnstileWidget> {
  WebViewController? _webView;
  bool _failed = false;
  int _retryVersion = 0;

  @override
  void initState() {
    super.initState();
    widget.controller?._bind(_reset);
    if (turnstileSiteKey.isNotEmpty) _initWebView();
  }

  void _initWebView() {
    _webView = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(Colors.transparent)
      ..addJavaScriptChannel(
        'ReactNativeWebView',
        onMessageReceived: _handleMessage,
      )
      ..setNavigationDelegate(
        NavigationDelegate(
          // Turnstile loads its interactive challenge in a
          // Cloudflare iframe. Blocking every navigation leaves
          // the widget stuck after the API script loads — allow
          // only its challenge origin (plus about:blank).
          onNavigationRequest: (request) =>
              request.url == 'about:blank' ||
                      request.url.startsWith(
                        'https://challenges.cloudflare.com/',
                      )
                  ? NavigationDecision.navigate
                  : NavigationDecision.prevent,
        ),
      )
      ..loadHtmlString(
        _buildHtml(turnstileSiteKey),
        baseUrl: _turnstileBaseUrl,
      );
  }

  void _reset() {
    widget.onToken(null);
    _webView?.runJavaScript(
      'if (window.turnstile) { try { window.turnstile.reset(); } catch (e) {} }',
    );
  }

  void _handleMessage(JavaScriptMessage message) {
    try {
      final msg = jsonDecode(message.message) as Map<String, dynamic>;
      if (msg['type'] == 'token' && msg['token'] is String) {
        setState(() => _failed = false);
        widget.onToken(msg['token'] as String);
      } else if (msg['type'] == 'expired' || msg['type'] == 'error') {
        if (msg['type'] == 'error') setState(() => _failed = true);
        widget.onToken(null);
      }
    } catch (_) {
      // A malformed postMessage is ignored — no token is reported.
    }
  }

  @override
  Widget build(BuildContext context) {
    if (turnstileSiteKey.isEmpty) {
      // Unconfigured: no key, no challenge — the request-code calls
      // proceed token-less and the server decides (see header note).
      return const Padding(
        padding: EdgeInsets.only(top: 14),
        child: Center(
          child: Text(
            'Bot check not configured yet.',
            style: TextStyle(color: Color(0xFF71717A), fontSize: 12),
          ),
        ),
      );
    }
    return SizedBox(
      height: 72,
      child: Column(
        children: [
          Expanded(
            child: WebViewWidget(
              key: ValueKey(_retryVersion),
              controller: _webView!,
            ),
          ),
          if (_failed)
            Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                const Text(
                  'Human verification failed to load.',
                  style: TextStyle(color: Color(0xFFF87171), fontSize: 12),
                ),
                TextButton(
                  onPressed: () {
                    setState(() {
                      _failed = false;
                      _retryVersion++;
                    });
                    _initWebView();
                  },
                  child: const Text('Retry'),
                ),
              ],
            ),
        ],
      ),
    );
  }
}
