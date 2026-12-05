// Cloudflare Turnstile widget (run-3 F-6.3) â€” bot check on the
// app's OTP request-code paths (signup + login + guardian verification).
//
// How it works: Turnstile's JS only runs in a browser, so the widget
// renders inside a react-native-webview WebView pointed at a tiny
// inline HTML page that loads
// https://challenges.cloudflare.com/turnstile/v0/api.js and renders
// the challenge. A solved challenge posts its token back via
// window.ReactNativeWebView.postMessage; the parent passes the token
// to requestSignupCode / requestForgotPassword (utils/phoneAuth.ts),
// which forward it as `turnstileToken`. The server verifies it
// against TURNSTILE_SECRET_KEY before issuing any SMS code. (The
// old comment named requestLoginCode here â€” the login-OTP client
// functions were deleted in L1; login uses the password flow now.)
//
// Config: EXPO_PUBLIC_TURNSTILE_SITE_KEY (public site key â€” safe to
// ship in the bundle; see mobile-app/.env.example). With no site key
// the widget renders a quiet notice and reports no token, and the
// request-code calls proceed without one â€” the server fails open
// while TURNSTILE_SECRET_KEY is unset, and rejects token-less
// requests once it is set. So the widget alone does not enforce
// anything: the site key + the Vercel secret key are both required
// (both are the USER's step â€” never invent a key value here).
//
// Dependency: react-native-webview (declared in package.json; run
// `npx expo install react-native-webview` on an unrestricted machine
// if node_modules was installed before it was added).
import React, { forwardRef, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

export const TURNSTILE_SITE_KEY = process.env.EXPO_PUBLIC_TURNSTILE_SITE_KEY ?? '';

/** Imperative handle (M-03): Turnstile tokens are single-use, so a
 * token spent on one verified call must never be reused for the
 * next. Call sites call reset() after each verified use to get a
 * fresh challenge + token. */
export interface TurnstileWidgetHandle {
  reset: () => void;
}

interface TurnstileWidgetProps {
  /** Called with a fresh token when the challenge solves, and with
   * null when the token expires / the widget errors â€” the parent
   * must not reuse a nulled token. */
  onToken: (token: string | null) => void;
}

const buildHtml = (sitekey: string): string => `<!DOCTYPE html>
<html><head><meta name="viewport" content="width=device-width, initial-scale=1" />
<style>html,body{margin:0;padding:0;background:transparent;display:flex;justify-content:center}</style>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer></script>
</head><body>
<div id="cf-turnstile"></div>
<script>
function post(msg){ window.ReactNativeWebView.postMessage(JSON.stringify(msg)); }
var renderAttempts = 0;
function renderWidget(){
  // O-11.2: capped retry â€” the old code retried every 200 ms
  // forever when the Turnstile script never loaded. After ~25 tries
  // (~5 s) give up and report an error so the parent can show a
  // clear error state instead of spinning silently.
  if (!window.turnstile) {
    renderAttempts++;
    if (renderAttempts > 25) { post({ type: 'error' }); return; }
    setTimeout(renderWidget, 200);
    return;
  }
  window.turnstile.render('#cf-turnstile', {
    sitekey: ${JSON.stringify(sitekey)},
    callback: function(token){ post({ type: 'token', token: token }); },
    'expired-callback': function(){ post({ type: 'expired' }); },
    'error-callback': function(){ post({ type: 'error' }); }
  });
}
renderWidget();
</script></body></html>`;

// react-native-webview's generic declaration types WebView as a plain
// FunctionComponent with no ref support, so any ref prop makes tsc
// reject the whole element (TS2769) â€” the ref itself is real at runtime
// (reset() calls injectJavaScript on it), so widen the component type
// locally instead of suppressing the error.
const WebViewWithRef = WebView as unknown as React.ComponentType<
  React.ComponentProps<typeof WebView> & { ref?: React.Ref<unknown> }
>;

const TurnstileWidget = forwardRef<TurnstileWidgetHandle, TurnstileWidgetProps>(function TurnstileWidget(
  { onToken },
  ref
) {
  const [failed, setFailed] = useState(false);
  const [retryVersion, setRetryVersion] = useState(0);
  const lastToken = useRef<string | null>(null);
  const webViewRef = useRef<WebView | null>(null);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;
  const html = useMemo(() => buildHtml(TURNSTILE_SITE_KEY), []);

  // M-03: reset the challenge so the next verified use gets a fresh
  // single-use token. turnstile.reset() with no widget id resets
  // every widget on the page â€” this page has exactly one â€” and the
  // render callback fires again with the new token.
  useImperativeHandle(ref, () => ({
    reset: () => {
      lastToken.current = null;
      onTokenRef.current(null);
      webViewRef.current?.injectJavaScript(
        'if (window.turnstile) { try { window.turnstile.reset(); } catch (e) {} } true;'
      );
    },
  }));

  if (!TURNSTILE_SITE_KEY) {
    // Unconfigured: no key, no challenge â€” the request-code calls
    // proceed token-less and the server decides (see header note).
    return (
      <View style={styles.notice}>
        <Text style={styles.noticeText}>Bot check not configured yet.</Text>
      </View>
    );
  }

  const handleMessage = (event: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(event.nativeEvent.data) as { type?: string; token?: string };
      if (msg.type === 'token' && typeof msg.token === 'string') {
        setFailed(false);
        lastToken.current = msg.token;
        onToken(msg.token);
      } else if (msg.type === 'expired' || msg.type === 'error') {
        lastToken.current = null;
        if (msg.type === 'error') setFailed(true);
        onToken(null);
      }
    } catch {
      // A malformed postMessage is ignored â€” no token is reported.
    }
  };

  return (
    <View style={styles.widget}>
      <WebViewWithRef
        key={retryVersion}
        ref={webViewRef}
        source={{ html }}
        style={styles.webview}
        originWhitelist={['*']}
        javaScriptEnabled
        domStorageEnabled={false}
        onMessage={handleMessage}
        onError={() => setFailed(true)}
        // Turnstile loads its interactive challenge in a Cloudflare
        // iframe. Blocking every navigation leaves the widget stuck
        // after the API script loads. Allow only its challenge origin.
        onShouldStartLoadWithRequest={({ url }) =>
          url === 'about:blank' || url.startsWith('https://challenges.cloudflare.com/')
        }
      />
      {failed ? (
        <View style={styles.errorRow}>
          <Text style={styles.errorText}>Bot check failed to load.</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => { setFailed(false); setRetryVersion((version) => version + 1); }}
            style={styles.retryButton}
          >
            <Text style={styles.retryText}>Retry</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
});

export default TurnstileWidget;

const styles = StyleSheet.create({
  widget: { height: 72, marginTop: 14, overflow: 'hidden' },
  webview: { backgroundColor: 'transparent' },
  notice: { marginTop: 14, alignItems: 'center' },
  noticeText: { color: '#71717a', fontSize: 12 },
  errorText: { color: '#f87171', fontSize: 12, textAlign: 'center', marginTop: 4 },
  errorRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10 },
  retryButton: { paddingHorizontal: 10, paddingVertical: 4 },
  retryText: { color: '#78dce8', fontSize: 12, fontWeight: '600' },
});

