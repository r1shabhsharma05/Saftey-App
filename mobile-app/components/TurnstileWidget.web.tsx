// H1/H3: WEB branch of the Turnstile widget. The native branch
// renders Turnstile inside a react-native-webview WebView, which is
// unsupported on web ("React Native WebView does not support this
// platform") â€” so on web the script loads directly into the page
// and the challenge renders into a plain DOM element. Same props
// and token contract as TurnstileWidget.tsx; Expo/Metro picks this
// file for web builds automatically (*.web.tsx). It does NOT import
// the native widget â€” that would pull react-native-webview into the
// web bundle. All window/document access is inside useEffect, so
// the Node static render is safe.
//
// Config: EXPO_PUBLIC_TURNSTILE_SITE_KEY (public site key â€” safe to
// ship in the bundle). With no site key the widget renders a quiet
// notice and reports no token, and the calls proceed without one â€”
// the server fails open while TURNSTILE_SECRET_KEY is unset, and
// rejects token-less requests once it is set. Both keys are the
// owner's step â€” never invent a key value here.
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

const TURNSTILE_SITE_KEY = process.env.EXPO_PUBLIC_TURNSTILE_SITE_KEY ?? '';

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

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, options: Record<string, unknown>) => string | undefined;
      reset?: (widgetId?: string) => void;
      remove?: (widgetId?: string) => void;
    };
  }
}

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

const TurnstileWidget = forwardRef<TurnstileWidgetHandle, TurnstileWidgetProps>(
  function TurnstileWidget({ onToken }, ref) {
  const [failed, setFailed] = useState(false);
  const [retryVersion, setRetryVersion] = useState(0);
  // Callback ref (not useRef<View>): the View's ref type is the
  // native element, and on web that IS the DOM node Turnstile needs.
  // A block-body callback returns undefined, so React 19 does not
  // mistake the assignment for a cleanup function.
  const containerRef = useRef<HTMLElement | null>(null);
  const widgetIdRef = useRef<string | undefined>(undefined);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;

  // M-03: reset the challenge so the next verified use gets a fresh
  // single-use token. turnstile.reset(widgetId) re-renders the
  // widget in place; the callback fires again with the new token.
  useImperativeHandle(ref, () => ({
    reset: () => {
      onTokenRef.current(null);
      try {
        window.turnstile?.reset?.(widgetIdRef.current);
      } catch {
        // Reset is best-effort â€” a stale token is still never
        // reused, because the parent cleared it above.
      }
    },
  }));

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return;
    let cancelled = false;

    const renderWidget = () => {
      if (cancelled || !window.turnstile) return;
      const el = containerRef.current;
      if (!el) return;
      try {
        widgetIdRef.current = window.turnstile.render(el, {
          sitekey: TURNSTILE_SITE_KEY,
          callback: (token: string) => { setFailed(false); onTokenRef.current(token); },
          'expired-callback': () => onTokenRef.current(null),
          'error-callback': () => {
            setFailed(true);
            onTokenRef.current(null);
          },
        });
      } catch {
        setFailed(true);
      }
    };

    if (window.turnstile) {
      renderWidget();
    } else {
      const script = document.createElement('script');
      script.src = SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      // L-16: no SRI hash on this script on purpose â€” Cloudflare
      // publishes no stable hash for api.js (the file changes
      // without versioning), so any hash here would be faked and
      // would break the widget on the next Cloudflare deploy
      // instead of protecting it. The residual (a compromised
      // Cloudflare script running on the token-bearing origin) is
      // covered by the CSP work, which is a separate workstream's
      // scope (see M-12). Do not add an integrity attribute here
      // without a Cloudflare-published hash.
      script.onload = renderWidget;
      script.onerror = () => setFailed(true);
      document.head.appendChild(script);
    }

    return () => {
      cancelled = true;
      if (widgetIdRef.current !== undefined) {
        try {
          window.turnstile?.remove?.(widgetIdRef.current);
        } catch {
          // Removal is cleanup-only â€” a leftover widget is harmless.
        }
      }
    };
  }, [retryVersion]);

  if (!TURNSTILE_SITE_KEY) {
    // Unconfigured: no key, no challenge â€” the calls proceed
    // token-less and the server decides (see header note).
    return (
      <View style={styles.notice}>
        <Text style={styles.noticeText}>Bot check not configured yet.</Text>
      </View>
    );
  }

  return (
    <View style={styles.widget}>
      <View
        ref={(el) => {
          containerRef.current = el as unknown as HTMLElement | null;
        }}
        style={styles.slot}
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
  }
);

export default TurnstileWidget;

const styles = StyleSheet.create({
  widget: { minHeight: 72, marginTop: 14, alignItems: 'center' },
  slot: { width: '100%', height: 72 },
  notice: { marginTop: 14, alignItems: 'center' },
  noticeText: { color: '#71717a', fontSize: 12 },
  errorText: { color: '#f87171', fontSize: 12, textAlign: 'center', marginTop: 4 },
  errorRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10 },
  retryButton: { paddingHorizontal: 10, paddingVertical: 4 },
  retryText: { color: '#78dce8', fontSize: 12, fontWeight: '600' },
});

