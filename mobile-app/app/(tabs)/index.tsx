ify({ payload: buildQueuedBatteryAlertPayload(payload), queuedAt: Date.now(), nextRetryAt: Date.now() })
        ).catch(() => {});
        if (kind === 'low') {
          showBanner('error', 'Low-battery alert could not be delivered — it is queued and will retry when the network returns.');
        } else {
          setBatteryFinalStatus('failed');
        }
      }
    } finally {
      batteryAlertInFlightRef.current = false;
    }
  };

  // Retry a queued battery alert when connectivity returns. Freshness
  // is re-checked against live refs before sending: a low warning
  // whose phone has since charged, or a final burst whose alert has
  // ended, is dropped as stale history. A still-valid failure is
  // kept with a 5-minute backoff; anything older than 6 hours is
  // dropped (a battery warning that old describes a dead phone).
  const flushPendingBatteryAlert = async (force = false): Promise<void> => {
    try {
      const raw = await secureGetItem('pendingBatteryAlert');
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const drop = async () => {
        await secureRemoveItem('pendingBatteryAlert').catch(() => {});
      };
      if (!parsed || !parsed.payload || Date.now() - (parsed.queuedAt || 0) > 6 * 60 * 60 * 1000) {
        await drop();
        return;
      }
      if (!force && Date.now() < (parsed.nextRetryAt || 0)) return;
      const p = parsed.payload;
      if (p.kind === 'low') {
        if (
          !batteryKnownRef.current ||
          batteryLevelRef.current > BATTERY_LOW_THRESHOLD ||
          batteryChargingRef.current === true ||
          lowBatterySentRef.current
        ) {
          await drop();
          return;
        }
      } else if (p.kind === 'final') {
        if (
          !batteryKnownRef.current ||
          statusRef.current !== 'ALERT ACTIVE' ||
          p.alertId !== activeAlertIdRef.current ||
          batteryLevelRef.current > BATTERY_FINAL_THRESHOLD ||
          finalBurstSentRef.current === p.alertId
        ) {
          await drop();
          return;
        }
      } else {
        await drop();
        return;
      }
      // Refresh position/battery from live refs when a fix exists;
      // otherwise keep the stored trigger-time values.
      const fresh = { ...p };
      if (
        latRef.current !== 'Loading...' &&
        lngRef.current !== 'Loading...' &&
        !isNaN(parseFloat(latRef.current)) &&
        !isNaN(parseFloat(lngRef.current))
      ) {
        fresh.lat = latRef.current;
        fresh.lng = lngRef.current;
      }
      fresh.battery = batteryLevelRef.current;
      const result = await postBatteryAlertOnce(fresh);
      if (result.success) {
        await drop();
        if (p.kind === 'low') {
          lowBatterySentRef.current = true;
          await AsyncStorage.setItem('batteryLowAlertSent', '1').catch(() => {});
        } else {
          finalBurstSentRef.current = p.alertId;
          setBatteryFinalStatus('sent');
        }
      } else {
        await secureSetItem(
          'pendingBatteryAlert',
          JSON.stringify({ ...parsed, payload: fresh, nextRetryAt: Date.now() + 300000 })
        ).catch(() => {});
      }
    } catch {
      /* the queue is best-effort */
    }
  };

  // Poll D4's GET /alert/:id for fresh receipts (a server retry can
  // flip a channel after the first response). A 404 keeps the last
  // known receipts: on serverless without Supabase configured, an id
  // created on another instance reads as "not found here" — blanking
  // the UI on that would be a lie about a delivered alert.
  const fetchAlertStatus = async (alertId: string): Promise<void> => {
    try {
      const response = await fetch(`${BACKEND_URL}/alert/${encodeURIComponent(alertId)}`, {
        headers: await getAuthHeaders(),
      });
      const data = await response.json().catch(() => null);
      if (data && data.success && data.alert && Array.isArray(data.alert.delivery)) {
        setDeliveryReceipts(data.alert.delivery);
        setAckCount(Array.isArray(data.alert.acks) ? data.alert.acks.length : 0);
        setEscalation(data.alert.escalation ?? null);
        setAlertGuardians(isValidAlertGuardians(data.alert.guardians) ? data.alert.guardians : null);
      }
    } catch {
      /* polling is best-effort; the last receipts stay on screen */
    }
  };

  // D21: one victim preset message to the responding guardians, then
  // refresh the guardian summary so the sent line appears.
  const sendVictimPreset = async (key: string): Promise<void> => {
    if (!activeAlertId) return;
    try {
      await sendAlertMessage(BACKEND_URL, activeAlertId, { sender: 'victim', key });
      await fetchAlertStatus(activeAlertId);
    } catch {
      /* best-effort like the rest of the SOS screen */
    }
  };

  // One live-tracking update while an alert is active. Fire-and-
  // forget: a failed update must never disturb the SOS screen.
  // D9: the active alert id rides along so the server can move the
  // contacts-side alert page to this position.
  const postLocationUpdate = async (uLat: string, uLng: string, uAlertId?: string | null): Promise<void> => {
    try {
      await fetch(`${BACKEND_URL}/location-update`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(await getAuthHeaders()),
        },
        body: JSON.stringify({ lat: uLat, lng: uLng, ...(uAlertId ? { alertId: uAlertId } : {}) }),
      });
    } catch {
      /* best-effort */
    }
  };

  // D16: start a Journey Guardian trip to a nearby safe place.
  // No local queue: a trip start that never reached the server is
  // retryable by tapping again — queueing it would create a stale
  // trip (wrong origin, expired ETA) when connectivity returns.
  const startJourney = async (place: SafePlace, etaMinutes: number): Promise<void> => {
    if (journeyBusy) return;
    if (lat === 'Loading...' || lng === 'Loading...' || isNaN(parseFloat(lat)) || isNaN(parseFloat(lng))) {
      showBanner('error', 'No location fix yet — SafeLife needs your GPS position to start a journey.');
      return;
    }
    setJourneyBusy(true);
    try {
      // D17: the escalation timer needs the traveller's emergency
      // contacts — same list SOS uses, phones only.
      const journeyContacts = await readEmergencyContacts();
      // D18: send the walking polyline the dashboard already fetched
      // for the map (GeoJSON [lng,lat] → {lat,lng}) so the server
      // measures deviation against the road, not the straight line.
      // Only when the fetched route is for THIS place — otherwise
      // the create goes without a route and the server falls back
      // to the straight line, exactly as before.
      const journeyRoute =
        route && routeState === 'ready' && routePlace && routePlace.id === place.id
          ? route.coordinates
              .filter((c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]))
              .map(([lng, lat]) => ({ lat, lng }))
          : undefined;
      const result = await createJourney(
        BACKEND_URL,
        {
          originLat: parseFloat(lat),
          originLng: parseFloat(lng),
          destLat: place.lat,
          destLng: place.lng,
          destinationLabel: place.name,
          etaMinutes,
          contacts: journeyContacts.map((c) => ({ phone: c.phone })),
          ...(journeyRoute && journeyRoute.length >= 2 ? { route: journeyRoute } : {}),
        },
        userData ? `${userData.first_name} ${userData.last_name}` : 'Unknown User'
      );
      if (!result.reached) {
        showBanner('error', 'Journey could not be started — the connection failed. Try again when the network returns.');
        return;
      }
      if (!result.success || !result.journey) {
        showBanner('error', `Journey could not be started — SafeLife refused the trip${result.error ? ` (${result.error})` : ''}. Check the destination and try again.`);
        return;
      }
      setJourney(result.journey);
      setJourneyViewUrl(result.viewUrl);
      setJourneyDistanceM(calculateDistance(parseFloat(lat), parseFloat(lng), place.lat, place.lng));
      await secureSetItem(
        JOURNEY_STORAGE_KEY,
        JSON.stringify({ id: result.journey.id, viewUrl: result.viewUrl })
      ).catch(() => {});
      showBanner('success', `Journey started — heading to ${place.name}. Share the link so your contacts can follow you.`);
    } catch {
      // readEmergencyContacts can throw where postJson cannot — without
      // this the tap dies silently (unhandled rejection, no banner).
      showBanner('error', 'Journey could not be started — something went wrong. Try again.');
    } finally {
      setJourneyBusy(false);
    }
  };

  // D17: answer the server's "Sab theek hai?" prompt. The poll
  // refreshes the journey right after, so a cleared prompt vanishes
  // on the next 30 s tick even if this set fails to stick locally.
  const answerJourneyCheckIn = async (ok: boolean): Promise<void> => {
    const current = journeyRef.current;
    if (!current || checkInBusy || !current.checkIn) return;
    setCheckInBusy(true);
    try {
      const result = await answerCheckIn(BACKEND_URL, current.id, ok);
      if (!result.reached || !result.success || !result.journey) {
        showBanner('error', 'Could not send your answer — try again.');
        return;
      }
      setJourney(result.journey);
      showBanner(
        'success',
        ok ? 'Got it — stay safe.' : 'Help is on the way — your emergency contacts have been alerted.'
      );
    } finally {
      setCheckInBusy(false);
    }
  };

  // D16: share the signed live-trip link with the native share sheet.
  // The link (not coordinates) is the live source — a pasted pin
  // would go stale the moment the user moves.
  const shareJourney = async (): Promise<void> => {
    const current = journeyRef.current;
    if (!current) return;
    try {
      await Share.share({ message: buildShareText(current, journeyViewUrl) });
    } catch {
      /* dismissed */
    }
  };

  // D16: end the active trip (arrived or cancelled). The server is
  // authoritative: only a journey it confirms finished clears the
  // local state — a transport failure leaves the trip running rather
  // than pretending it ended.
  const endActiveJourney = async (action: 'arrived' | 'cancelled'): Promise<void> => {
    const current = journeyRef.current;
    if (!current || journeyBusy) return;
    setJourneyBusy(true);
    try {
      const finished = await endJourney(BACKEND_URL, current.id, action);
      if (!finished) {
        showBanner('error', 'Could not reach SafeLife to end the journey — it is still active. Try again.');
        return;
      }
      setJourney(null);
      setJourneyViewUrl(null);
      setJourneyDistanceM(null);
      lastJourneyTrackRef.current = null;
      await secureRemoveItem(JOURNEY_STORAGE_KEY).catch(() => {});
      showBanner(
        'success',
        action === 'arrived' ? 'Journey complete — you arrived safely.' : 'Journey cancelled.'
      );
    } finally {
      setJourneyBusy(false);
    }
  };

  // D16: poll the active journey (same 30 s cadence as the alert
  // receipts poll). A transport failure keeps the last known trip —
  // blanking the card on a flaky link would be a lie about a live
  // journey. A server-side finished state clears it: the trip ended
  // elsewhere (another device, or the server), and the card must not
  // keep offering ARRIVED for a trip that is over.
  const fetchJourneyStatus = async (journeyId: string): Promise<void> => {
    try {
      const live = await fetchJourney(BACKEND_URL, journeyId);
      if (!live) return;
      if (live.state !== 'active') {
        setJourney(null);
        setJourneyViewUrl(null);
        setJourneyDistanceM(null);
        lastJourneyTrackRef.current = null;
        await secureRemoveItem(JOURNEY_STORAGE_KEY).catch(() => {});
        showBanner('success', 'Your journey ended.');
        return;
      }
      setJourney(live);
      const la = parseFloat(latRef.current);
      const ln = parseFloat(lngRef.current);
      if (Number.isFinite(la) && Number.isFinite(ln)) {
        setJourneyDistanceM(calculateDistance(la, ln, live.destination.lat, live.destination.lng));
      }
    } catch {
      /* polling is best-effort; the last trip stays on screen */
    }
  };

  // Live tracking (F2): the backend's /location-update endpoint had
  // zero callers, so the "LIVE LOCATION TRACKING" link in the SOS
  // Telegram message pointed at the static trigger-time pin while
  // claiming real-time updates. While an alert is active, send an
  // update whenever the user has moved ≥25m and ≥30s have passed
  // since the last one. The first fix after activation only seeds
  // the baseline — /alert already delivered that position.
  useEffect(() => {
    if (status !== 'ALERT ACTIVE') {
      lastTrackRef.current = null;
      return;
    }
    const la = parseFloat(lat);
    const ln = parseFloat(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln)) return;
    const last = lastTrackRef.current;
    const now = Date.now();
    if (!last) {
      lastTrackRef.current = { lat: la, lng: ln, at: now };
      return;
    }
    if (now - last.at < 30000) return;
    if (calculateDistance(last.lat, last.lng, la, ln) < 25) return;
    lastTrackRef.current = { lat: la, lng: ln, at: now };
    postLocationUpdate(lat, lng, activeAlertId);
  }, [status, lat, lng, activeAlertId]);

  // D5 delivery-status polling: while an alert is active, refresh its
  // receipts every 30s (the live-tracking cadence) so a server-side
  // retry shows up in the AlertActiveView without a manual refresh.
  // Ticks are skipped while backgrounded (AppState gate, 11.1), and
  // polling stops the moment the alert stops.
  useEffect(() => {
    if (status !== 'ALERT ACTIVE' || !activeAlertId) return;
    const id = setInterval(() => {
      if (AppState.currentState === 'active') fetchAlertStatus(activeAlertId);
    }, 30000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, activeAlertId]);

  // D16: live journey tracking — same ≥25 m / ≥30 s cadence as alert
  // tracking, posted to the journey instead of the alert. The first
  // fix after starting only seeds the baseline — POST /journeys
  // already delivered the origin. Distance-to-destination updates
  // here too, so the card counts down without a server round-trip.
  useEffect(() => {
    if (!journey || journey.state !== 'active') {
      lastJourneyTrackRef.current = null;
      return;
    }
    const la = parseFloat(lat);
    const ln = parseFloat(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln)) return;
    setJourneyDistanceM(calculateDistance(la, ln, journey.destination.lat, journey.destination.lng));
    const last = lastJourneyTrackRef.current;
    const now = Date.now();
    if (!last) {
      lastJourneyTrackRef.current = { lat: la, lng: ln, at: now };
      return;
    }
    if (now - last.at < 30000) return;
    if (calculateDistance(last.lat, last.lng, la, ln) < 25) return;
    lastJourneyTrackRef.current = { lat: la, lng: ln, at: now };
    void postJourneyLocation(BACKEND_URL, journey.id, la, ln);
  }, [journey, lat, lng]);

  // D16: journey status polling — refresh the trip every 30s while
  // it is active, so an ETA/overdue change (or a finish from another
  // device) reaches the card. Ticks are skipped while backgrounded
  // (AppState gate, 11.1); polling stops the moment the trip ends.
  const activeJourneyId = journey && journey.state === 'active' ? journey.id : null;
  useEffect(() => {
    if (!activeJourneyId) return;
    const id = setInterval(() => {
      if (AppState.currentState === 'active') fetchJourneyStatus(activeJourneyId);
    }, 30000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeJourneyId]);

  // D11: fire the battery alert the moment a threshold is crossed —
  // level, charging state, alert status and position changes all
  // re-run this. decide() plus the sent refs make it fire once per
  // cycle; climbing above the re-arm level clears the low flag so a
  // later drain warns again. Unknown battery readings never fire.
  useEffect(() => {
    if (!batteryKnownRef.current) return;
    if (batteryLevel > BATTERY_REARM_LEVEL && lowBatterySentRef.current) {
      lowBatterySentRef.current = false;
      AsyncStorage.removeItem('batteryLowAlertSent').catch(() => {});
    }
    const kind = decideBatteryAlert({
      level: batteryLevel,
      charging: batteryCharging,
      alertActive: status === 'ALERT ACTIVE',
      lowSent: lowBatterySentRef.current,
      finalSent: !!activeAlertId && finalBurstSentRef.current === activeAlertId,
    });
    if (!kind) return;
    void sendBatteryAlert(kind);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batteryLevel, batteryCharging, status, activeAlertId, lat, lng]);

  // Send a previously queued SOS (stored only when the alert never
  // reached the server — a reached alert is server-owned, never
  // queued, so this can never duplicate an SOS). Backoff-gated
  // unless `force` (the queued pill's RETRY NOW): a flush that fails
  // to reach the server pushes nextRetryAt out by the backoff table
  // instead of retrying on every foreground event. A flush that
  // reaches the server drops the queue item even when delivery
  // itself failed — the server's retry owns that alert from here.
  const flushPendingSOS = async (force = false) => {
    if (flushInFlightRef.current) return;
    flushInFlightRef.current = true;
    // M-10: the generation at flush start — a cancel that lands
    // while the POST below is in flight bumps it, and the checks
    // after the await must honour that cancel.
    const generation = cancelGenerationRef.current;
    try {
      const raw = await secureGetItem('pendingSOS');
      if (!raw) {
        setQueuedSOS(false);
        return;
      }
      const parsed = JSON.parse(raw) as QueuedSOS;
      // A queued alert older than a day is history, not an emergency —
      // drop it instead of retrying it on every foreground forever.
      if (!parsed || Date.now() - (parsed.queuedAt || 0) > 24 * 60 * 60 * 1000) {
        await secureRemoveItem('pendingSOS');
        setQueuedSOS(false);
        return;
      }
      if (!force && Date.now() < (parsed.nextRetryAt || 0)) return;
      if (!parsed.payload) {
        await secureRemoveItem('pendingSOS');
        setQueuedSOS(false);
        return;
      }
      const result = await postAlertOnce(parsed.payload);
      // M-10: the user cancelled while this POST was in flight.
      // Never resurrect the queue entry and never report success
      // for an SOS the user stopped — the queue item is already
      // gone (the cancel removed it) and it stays gone.
      if (cancelGenerationRef.current !== generation) return;
      if (!result.reached) {
        // Still never reached the server: keep it queued, back off —
        // but only if the stored entry is still THIS one. Re-read
        // first: a cancel (or a newer queued SOS) must not be
        // overwritten by this flush's stale copy.
        const storedRaw = await secureGetItem('pendingSOS').catch(() => null);
        const stored = storedRaw ? (JSON.parse(storedRaw) as QueuedSOS | null) : null;
        if (!stored || stored.queuedAt !== parsed.queuedAt) {
          setQueuedSOS(!!stored);
          return;
        }
        const attempts = (parsed.attempts || 0) + 1;
        const delay = QUEUE_BACKOFF_MS[Math.min(attempts - 1, QUEUE_BACKOFF_MS.length - 1)];
        await secureSetItem(
          'pendingSOS',
          JSON.stringify({ ...parsed, attempts, nextRetryAt: Date.now() + delay })
        ).catch(() => {});
        setQueuedSOS(true);
        return;
      }
      await secureRemoveItem('pendingSOS');
      setQueuedSOS(false);
      if (result.alertId) {
        setActiveAlertId(result.alertId);
        AsyncStorage.setItem('lastAlertId', result.alertId).catch(() => {});
      }
      if (result.delivery) setDeliveryReceipts(result.delivery);
      if (result.success) {
        showBanner('success', 'Queued SOS delivered — your earlier alert just reached SafeLife on Telegram.');
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } else if (result.retry?.queued) {
        showBanner('error', 'Queued SOS reached SafeLife but delivery failed — the server will keep retrying it.');
      } else {
        showBanner('error', 'Queued SOS reached SafeLife but could not be delivered, and automatic retry is not configured — tap SOS again if you are still in danger.');
      }
    } catch {
      /* the queue is best-effort */
    } finally {
      flushInFlightRef.current = false;
    }
  };

  // A queued SOS auto-sends on reconnect — without a cancel, a
  // user who is safe again has no way to stop it. Cancelling drops
  // the stored payload, so the flush finds nothing to send — and
  // bumps the generation first, so a flush already in flight (M-10)
  // cannot re-save the entry or report a success after the cancel.
  const handleCancelQueuedSOS = async () => {
    cancelGenerationRef.current += 1;
    // Honest wording when a flush is mid-flight: the cancel stops
    // any re-send, but a POST that already reached the server
    // cannot be recalled — the banner must not claim otherwise.
    const flushInFlight = flushInFlightRef.current;
    await secureRemoveItem('pendingSOS').catch(() => {});
    setQueuedSOS(false);
    showBanner(
      'success',
      flushInFlight
        ? 'Cancel requested — the queued SOS will not be re-sent. If it already reached SafeLife it cannot be recalled.'
        : 'Queued SOS cancelled — nothing will be sent.'
    );
  };

  // D26 stealth recording — the recorder components mount with the
  // ALERT ACTIVE view below and only once the SOS has REACHED the
  // server (an alertId exists): a never-reached SOS has no alert to
  // attach evidence to, and its queue (D5) re-sends the SOS itself.
  // Recording never blocks or delays the SOS — a denied mic/camera
  // just means that half is missing, and the alert proceeds.
  // One finished 5 s segment: enqueue durably, then try the upload
  // now — the flush is also retried on reconnect/foreground, so a
  // failed attempt here is a backoff, never a loss.
  const handleEvidenceChunk = async (kind: EvidenceKind, uri: string) => {
    const alertId = activeAlertIdRef.current;
    if (!alertId) return;
    const chunk = await enqueueEvidenceChunk(alertId, kind, uri);
    if (chunk) void flushEvidenceQueueNow();
  };

  const flushEvidenceQueueNow = async () => {
    if (evidenceFlushInFlightRef.current) return;
    evidenceFlushInFlightRef.current = true;
    try {
      await flushEvidenceQueue(BACKEND_URL);
    } catch {
      /* the queue persists; the next flush retries */
    } finally {
      evidenceFlushInFlightRef.current = false;
    }
  };

  // SMS needs no data connection at all — the last-resort channel when
  // the network is down. Opens the user's SMS app with the SOS text
  // prefilled; they pick a contact and hit send.
  const sendSOSviaSMS = () => {
    const who = userData ? `${userData.first_name} ${userData.last_name}` : 'a SafeLife user';
    const text =
      `SOS! I need help. I am ${who}. My location: ` +
      `https://maps.google.com/?q=${lat},${lng} (battery ${batteryKnownRef.current ? `${batteryLevel}%` : 'unknown'}) — sent from SafeLife`;
    Linking.openURL(`sms:?&body=${encodeURIComponent(text)}`).catch(() => {});
  };

  // M-11: one idempotency id per SOS attempt-set. The same id
  // rides every retry of the same SOS (postAlertWithRetry) and the
  // queued re-send (the payload is stored whole), so the server can
  // dedup a retry whose first response was lost instead of
  // dispatching the same SOS twice. Contract: the backend dedups
  // on `clientAlertId` — until the server honours it, the id is
  // sent but duplicates are still possible server-side.
  const newClientAlertId = (): string => {
    try {
      const uuid = (crypto as { randomUUID?: () => string }).randomUUID;
      if (typeof uuid === 'function') return uuid();
    } catch {
      /* fall through to the getRandomValues form below */
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };

  // M-14: a voice/shake trigger does not send at once — it arms a
  // 10 s on-device cancel window (the window voiceTrigger.ts
  // references as a backstop, which did not exist until now). The
  // countdown banner is the only thing standing between a false
  // trigger (TV saying "help help", a bumpy bus) and a live SOS.
  // The 60 s detector cooldowns still apply after firing.
  const clearPendingTrigger = () => {
    if (pendingTimerRef.current) clearInterval(pendingTimerRef.current);
    pendingTimerRef.current = null;
    pendingTriggerRef.current = null;
    pendingSendOnReturnRef.current = false;
    setPendingTrigger(null);
  };

  const armTrigger = (source: 'voice' | 'shake') => {
    if (pendingTriggerRef.current || activeAlertIdRef.current) return;
    pendingTriggerRef.current = { source };
    setPendingTrigger({ source, secondsLeft: 10 });
    const endsAt = Date.now() + 10000;
    pendingTimerRef.current = setInterval(() => {
      const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
      if (left <= 0) {
        clearPendingTrigger();
        void sendSOSAlert(source);
        return;
      }
      setPendingTrigger({ source, secondsLeft: left });
    }, 1000);
  };

  const cancelPendingTrigger = () => {
    clearPendingTrigger();
    showBanner('success', 'SOS cancelled — nothing was sent.');
  };

  // Latest armTrigger in a ref so the speech listener (subscribed
  // once) always arms with fresh state — same pattern as sendSOSRef.
  const armTriggerRef = useRef(armTrigger);
  armTriggerRef.current = armTrigger;

  const sendSOSAlert = async (triggerSource: SosTriggerSource = 'button') => {
    // In-flight guard: a double-tap (or a tap during the press
    // animation) used to launch concurrent POSTs — the duplicate could
    // hit the backend rate limiter and report failure for an SOS that
    // actually went through.
    if (sosInFlightRef.current) return;
    sosInFlightRef.current = true;
    // M-14: a button SOS supersedes an armed voice/shake trigger —
    // without this the countdown would fire a second SOS after
    // this one.
    clearPendingTrigger();
    // Block only when NO coordinates exist at all — neither a live fix
    // nor a cached one (lat/lng stay 'Loading...' only in that case).
    // Never send placeholder strings: the backend rejects non-numeric
    // coordinates with a 400.
    if (lat === 'Loading...' || lng === 'Loading...' || isNaN(parseFloat(lat)) || isNaN(parseFloat(lng))) {
      sosInFlightRef.current = false;
      showBanner('error', 'No location fix yet — SafeLife needs your GPS position for an SOS. Enable GPS / location permission and try again.');
      return;
    }
    setIsLoading(true);
    setStatus('ALERT ACTIVE');
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);

    // Emergency contacts picked in the Contacts tab (cached locally at
    // save time) ride along with every SOS so the backend can list them
    // in the alert message.
    const sosContacts = await readEmergencyContacts();

    const payload = {
      lat,
      lng,
      name: userData ? `${userData.first_name} ${userData.last_name}` : 'Unknown User',
      phone: userData ? userData.phone : 'Not Provided',
      battery: batteryLevel,
      status: isMoving ? 'Moving' : 'Stationary',
      nearestStation,
      contacts: sosContacts,
      // M-11: idempotency id for this SOS attempt-set (see
      // newClientAlertId) — same id on every retry and queued
      // re-send of this SOS; a new SOS gets a new id.
      clientAlertId: newClientAlertId(),
      // D25/D28: which input fired this SOS — the server allowlists
      // it and records it on the alert (audit + D29 feature logging).
      triggerSource,
    };

    try {
      const result = await postAlertWithRetry(payload);
      if (result.reached) {
        // The server owns this alert now — even on total delivery
        // failure. Never queue a reached alert: re-POSTing it later
        // would be a second SOS, not a retry.
        if (result.alertId) {
          setActiveAlertId(result.alertId);
          AsyncStorage.setItem('lastAlertId', result.alertId).catch(() => {});
        }
        if (result.delivery) setDeliveryReceipts(result.delivery);
        // D11: a new alert gets a fresh final-burst allowance.
        finalBurstSentRef.current = null;
        setBatteryFinalStatus(null);
        await secureRemoveItem('pendingSOS').catch(() => {});
        setQueuedSOS(false);
        if (!result.success) {
          // Success needs no dialog: the screen switches to the ALERT
          // ACTIVE view, which is the confirmation. Failure drops
          // back to SAFE with an honest reason, not a queue promise
          // the server already covers (or honestly does not).
          setStatus('SAFE');
          showBanner(
            'error',
            result.retry?.queued
              ? 'SOS reached SafeLife but delivery failed — the server will keep retrying it. Send it by SMS now if you need another channel.'
              : 'SOS reached SafeLife but could not be delivered, and automatic retry is not configured yet — tap SOS again, or send it by SMS now.'
          );
        }
      } else {
        // Never reached the server — the only case the local queue
        // is for. flushPendingSOS auto-sends when connectivity
        // returns, with backoff; tell the user honestly, with an SMS
        // escape hatch that works with zero data connection.
        const queued: QueuedSOS = { payload, queuedAt: Date.now(), attempts: 0, nextRetryAt: Date.now() };
        await secureSetItem('pendingSOS', JSON.stringify(queued)).catch(() => {});
        setQueuedSOS(true);
        setStatus('SAFE');
        showBanner(
          'error',
          'SOS could not be delivered — the connection failed. It is queued and will auto-send when the network returns, or send it by SMS now.'
        );
      }
    } finally {
      sosInFlightRef.current = false;
      setIsLoading(false);
    }
  };

  // The button asks first: a live SOS goes to family, guardians
  // and SafeLife at once, and one tap used to fire it with no way
  // back. The dialog names the recipients so the tap is informed.
  // Voice and shake triggers get a 10 s cancel window instead
  // (M-14, armTrigger above) — hands-free means the user cannot
  // confirm up front, so the window is the confirmation.
  const handleSOSPress = async () => {
    // One haptic on the semantic event, in the same frame as the
    // visual press (animate-expo). The scale itself is driven by the
    // button's press-in / press-out handlers below.
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    const contacts = await readEmergencyContacts();
    const recipients =
      contacts.length > 0
        ? contacts.map((c) => c.name || c.phone).join(', ')
        : null;
    showAppDialog(
      'Send SOS alert?',
      recipients
        ? `This sends a live SOS to SafeLife, nearby guardians and your emergency contacts (${recipients}), with your live location.`
        : 'No emergency contacts saved — the alert still goes to SafeLife and nearby guardians. Add contacts in the Contacts tab so family gets it too.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Send SOS', style: 'destructive', onPress: () => void sendSOSAlert() },
      ]
    );
  };

  // D28 voice trigger: latest sendSOSAlert in a ref so the speech
  // listener subscribes once (not per location fix) yet always
  // fires with fresh coordinates. Status is shown honestly — in
  // Expo Go the native recognizer is absent ('unavailable').
  const sendSOSRef = useRef(sendSOSAlert);
  sendSOSRef.current = sendSOSAlert;
  const [voiceStatus, setVoiceStatus] = useState<VoiceListenerStatus>('stopped');

  // D28 wake-word listener: "help help" while this tab is mounted
  // arms the 10 s cancel window (M-14) instead of firing at once.
  // Stops while an alert is live (evidence recording owns the mic;
  // sendSOSAlert's in-flight guard is the second lock). No native
  // recognizer (Expo Go) → status 'unavailable', button unaffected.
  useEffect(() => {
    if (activeAlertId) {
      setVoiceStatus('stopped');
      return;
    }
    const stop = startVoiceListener({
      onFired: () => armTriggerRef.current('voice'),
      onStatus: setVoiceStatus,
    });
    return stop;
  }, [activeAlertId]);

  // D28 shake trigger (swapped into D25 per A7): three sharp shakes
  // while this tab is mounted arm the 10 s cancel window (M-14).
  // The listener re-subscribes on every location fix so its closure
  // always carries the latest coordinates; an SOS already live (or
  // in flight, inside sendSOSAlert) never double-fires. No
  // accelerometer on the device → the SOS button is unaffected.
  useEffect(() => {
    let subscription: { remove: () => void } | null = null;
    let cancelled = false;
    Accelerometer.isAvailableAsync()
      .then((available) => {
        if (!available || cancelled) return;
        Accelerometer.setUpdateInterval(100);
        subscription = Accelerometer.addListener(({ x, y, z }) => {
          if (activeAlertId) return;
          if (shakeDetectorRef.current.feed(x, y, z)) armTrigger('shake');
        });
      })
      .catch(() => {
        /* no accelerometer — button SOS unaffected */
      });
    return () => {
      cancelled = true;
      subscription?.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAlertId, lat, lng]);

  // Emergency call: a tel: link that cannot open used to fail
  // silently on web. Check first and say so honestly instead.
  const handleCallEmergency = async () => {
    try {
      if (await Linking.canOpenURL('tel:112')) {
        await Linking.openURL('tel:112');
      } else {
        showBanner('error', 'Calling is not available here — dial 112 directly.');
      }
    } catch {
      showBanner('error', 'Could not open the dialer — dial 112 directly.');
    }
  };

  const handleShareLocation = async () => {
    if (lat === 'Loading...') {
      showBanner('error', 'Waiting for a GPS fix before sharing your location.');
      return;
    }
    const message = `SafeLife — my live location: https://maps.google.com/?q=${lat},${lng}`;
    if (Platform.OS === 'web') {
      // Desktop browsers have no share sheet: react-native-web's
      // Share rejects there, which the old catch swallowed silently.
      // Use the browser share sheet where it exists, clipboard otherwise.
      if (typeof navigator.share === 'function') {
        try {
          await navigator.share({ text: message });
          return;
        } catch {
          /* dismissed — fall through to the clipboard copy */
        }
      }
      try {
        await navigator.clipboard.writeText(message);
        showBanner('success', 'Location link copied — paste it anywhere to share.');
        return;
      } catch {
        showBanner('error', 'Could not share or copy the location link.');
        return;
      }
    }
    try {
      await Share.share({ message });
    } catch {
      /* dismissed */
    }
  };

  const handleNavigateNearest = () => {
    if (lat === 'Loading...' || cachedSafePlaces.length === 0) {
      showBanner('error', 'Still scanning for nearby safe places — try again in a moment.');
      return;
    }
    const ranked = rankSafePlaces(cachedSafePlaces, parseFloat(lat), parseFloat(lng));
    const best = ranked[0];
    if (best) {
      Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${best.lat},${best.lng}`);
    }
  };

  // Round 9 (defect 3): an unnamed OSM police node never becomes a
  // row — and therefore never a directions target. Predict rows are
  // Google-verified names, so they always pass isNamedPlace.
  const policeStations =
    lat !== 'Loading...'
      ? rankSafePlaces(
          cachedSafePlaces.filter((p) => p.category === 'police' && isNamedPlace(p)),
          parseFloat(lat),
          parseFloat(lng)
        ).slice(0, 5)
      : [];

  // D14: the route target is the nearest-best safe place — rankSafePlaces
  // weighs distance by category (police first), so this is the same
  // "best" the RESCUE button and the SOS message already use.
  // WHY: rankedPlaces was rebuilt from live lat/lng on every render, so
  // every GPS jitter re-sorted the chips under the user's finger. Rounding
  // to ~100 m (same granularity as the route key) re-sorts only on real
  // movement or a places refetch; the card's DOM nodes stop churning and
  // taps land on the chip the user actually pressed.
  const rankedPlaces = useMemo(
    () => (lat !== 'Loading...' ? rankSafePlaces(cachedSafePlaces, parseFloat(lat), parseFloat(lng)) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cachedSafePlaces, parseFloat(lat).toFixed(3), parseFloat(lng).toFixed(3)],
  );
  // Round 11: the pick is pinned by the frozen card (see the consts
  // above for why the perceived-distance margin cannot hold it).
  // The pinned place stands while it is still listed, the user is
  // within 500 m of the pin fix, and the entry is fresh; otherwise
  // the top-ranked place wins and re-pins on the next /route fetch.
  const routePlace = useMemo(
    () => {
      if (rankedPlaces.length === 0) return null;
      const pinned = routeCardCache;
      if (
        pinned &&
        lat !== 'Loading...' &&
        lng !== 'Loading...' &&
        routeCardCacheIsFresh(pinned, lat, lng)
      ) {
        const match = rankedPlaces.find((p) => String(p.id) === pinned.placeId);
        if (match) return match;
      }
      return rankedPlaces[0];
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rankedPlaces, routeCardCache, parseFloat(lat).toFixed(3), parseFloat(lng).toFixed(3)],
  );

  // D15: the route badge blends the destination's safety with the
  // walk's exposure (0.6 / 0.4) — a short walk to a closed cafe is not
  // "safe" just because it is short. Round 11: the frozen badge wins
  // while a frozen card is on screen, so a fresh place score cannot
  // move it between loads.
  const routeSafety =
    frozenRouteSafety ??
    (route && routePlace && routePlace.safety && route.safety
      ? combineRouteSafety(routePlace.safety, route.safety)
      : null);

  // Round 11: load the frozen route card once — before the route
  // effect below can fire, the pin must already be in state.
  useEffect(() => {
    AsyncStorage.getItem(ROUTE_CARD_CACHE_KEY)
      .then((raw) => {
        const entry = parseRouteCardCache(raw);
        if (entry) setRouteCardCache(entry);
      })
      .catch(() => {});
  }, []);

  // D14: fetch the walking route to the nearest-best place. The key
  // rounds the position to 3 decimals (~100 m): the route refetches
  // when the user actually moves, not on every GPS tick. A failed fetch
  // is an honest error state with the Google Maps escape hatch — never
  // a drawn straight line pretending to be a route.
  useEffect(() => {
    if (!routePlace || lat === 'Loading...' || lng === 'Loading...') {
      setRouteState('idle');
      return;
    }
    // Round 11: frozen card first — same destination, same figures,
    // same badge, no fresh /route coin toss. The coordinates ride
    // along so the journey polyline still works from the frozen card.
    const cached = routeCardCache;
    if (cached && cached.placeId === String(routePlace.id) && routeCardCacheIsFresh(cached, lat, lng)) {
      setRoute({
        coordinates: cached.coordinates,
        distanceM: cached.distanceM,
        durationS: cached.durationS,
        safety:
          cached.exposureSafety ??
          scoreRouteLocal({ distanceM: cached.distanceM, durationS: cached.durationS }),
      });
      setFrozenRouteSafety(cached.combinedSafety);
      setRouteState('ready');
      return;
    }
    const key = `${routePlace.id}|${parseFloat(lat).toFixed(3)},${parseFloat(lng).toFixed(3)}`;
    if (key === routeKeyRef.current && (route || routeInFlightRef.current)) return;
    routeKeyRef.current = key;
    routeInFlightRef.current = true;
    let cancelled = false;
    setRouteState('loading');
    (async () => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        // Rounded origin, same as the key: the request is identical
        // for an identical key (and lands in the backend's own
        // 3-decimal grid cache), so a refetch cannot smuggle in a
        // different origin's geometry.
        const fromLat = parseFloat(lat).toFixed(3);
        const fromLng = parseFloat(lng).toFixed(3);
        const response = await fetch(
          `${BACKEND_URL}/route?fromLat=${fromLat}&fromLng=${fromLng}&toLat=${routePlace.lat}&toLng=${routePlace.lng}`,
          { headers: await getAuthHeaders(), signal: controller.signal }
        );
        clearTimeout(timer);
        const data = await response.json().catch(() => null);
        if (cancelled) return;
        if (
          response.ok &&
          data &&
          data.success === true &&
          Array.isArray(data.coordinates) &&
          data.coordinates.length >= 2 &&
          Number.isFinite(data.distanceM) &&
          Number.isFinite(data.durationS)
        ) {
          // Round 11: never display a walk faster than 80 m/min.
          // /route races two OSRM hosts and one of them answered
          // 214 s for 3770 m (60 km/h — car speed, not a walk), so
          // the raw duration is floored at the distance it covers.
          // The floor also feeds the exposure score, so the badge
          // cannot swing 90↔40 on the same trip.
          const durationS = Math.max(
            data.durationS,
            Math.ceil((data.distanceM / WALK_M_PER_MIN) * 60),
          );
          // D15: the backend scores the walk's exposure; an unusable or
          // missing score is computed locally from the same rule table
          // instead of hiding the badge.
          const exposure = isValidSafety(data.safety)
            ? data.safety
            : scoreRouteLocal({ distanceM: data.distanceM, durationS });
          const combined =
            routePlace.safety ? combineRouteSafety(routePlace.safety, exposure) : null;
          const entry: RouteCardCacheEntry = {
            placeId: String(routePlace.id),
            originLat: parseFloat(fromLat),
            originLng: parseFloat(fromLng),
            distanceM: data.distanceM,
            durationS,
            coordinates: data.coordinates,
            exposureSafety: exposure,
            combinedSafety: combined,
            ts: Date.now(),
          };
          setRoute({ coordinates: data.coordinates, distanceM: data.distanceM, durationS, safety: exposure });
          setFrozenRouteSafety(combined);
          setRouteCardCache(entry);
          AsyncStorage.setItem(ROUTE_CARD_CACHE_KEY, JSON.stringify(entry)).catch(() => {});
          setRouteState('ready');
        } else {
          setRoute(null);
          setFrozenRouteSafety(null);
          setRouteState('error');
        }
      } catch {
        if (!cancelled) {
          setRoute(null);
          setFrozenRouteSafety(null);
          setRouteState('error');
        }
      } finally {
        routeInFlightRef.current = false;
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routePlace?.id, routePlace?.lat, routePlace?.lng, lat, lng]);

  // M-13: a foreground re-check found this build below the min —
  // block the tab with the same no-bypass screen _layout shows at
  // launch. Rendered here (not in _layout, which checks once) so a
  // build that goes stale mid-session is still caught.
  if (forceUpdate) {
    return (
      <ForceUpdateScreen
        minSupportedVersion={forceUpdate.minSupportedVersion}
        latestVersion={forceUpdate.latestVersion}
      />
    );
  }

  if (status === 'ALERT ACTIVE') {
    return (
      <>
        {/* D26: both recorder halves mount only while an alert with
            an id is live — unmounting them ends the loops (the audio
            half emits its partial segment on unmount). No preview:
            the 1×1 camera view is invisible by design. */}
        {activeAlertId ? (
          <>
            <StealthCamera onChunk={(kind, uri) => void handleEvidenceChunk(kind, uri)} />
            <StealthAudioRecorder onChunk={(kind, uri) => void handleEvidenceChunk(kind, uri)} />
          </>
        ) : null}
        <AlertActiveView
          lat={lat}
          lng={lng}
          delivery={deliveryReceipts}
          ackCount={ackCount}
          escalation={escalation}
          batteryFinalStatus={batteryFinalStatus}
          guardians={alertGuardians}
          alertId={activeAlertId}
          onSendPreset={sendVictimPreset}
          cachedSafePlaces={cachedSafePlaces}
          onStop={() => {
            setStatus('SAFE');
            // D11: the final-burst line belongs to the ended alert.
            finalBurstSentRef.current = null;
            setBatteryFinalStatus(null);
            setAlertGuardians(null);
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          }}
        />
      </>
    );
  }

  return (
    <View style={styles.root}>
      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        {/* Header */}
        <View style={styles.header}>
          <View style={styles.headerTitleRow}>
            <Ionicons name="shield-checkmark" size={22} color={Theme.colors.primary} />
            <Text style={styles.brandTitle}>SafeLife</Text>
          </View>
          <StatusPill
            label={status === 'SAFE' ? 'No active alert' : 'Alert active'}
            color={status === 'SAFE' ? Theme.colors.success : Theme.colors.error}
            pulse={status !== 'SAFE'}
          />
        </View>

        <View style={styles.intro}>
          <Text style={styles.eyebrow}>PERSONAL SAFETY</Text>
          <Text style={styles.introTitle}>Emergency tools, in one place.</Text>
          <Text style={styles.introSub}>
            Check your location, reach your circle, or find nearby safe places.
          </Text>
        </View>

        {/* Guardian badge */}
        <View style={styles.badgeRow}>
          <StatusPill
            label={
              !guardian
                ? 'No guardian linked'
                : guardian.state !== 'verified'
                  ? 'Verification pending'
                  : guardian.available
                    ? 'Guardian available'
                    : 'Guardian unavailable'
            }
            color={
              guardian?.state === 'verified' && guardian.available
                ? Theme.colors.success
                : guardian?.state === 'pending'
                  ? Theme.colors.warning
                  : Theme.colors.onSurfaceVariant
            }
            pulse={guardian?.state === 'verified' && guardian.available}
          />
        </View>

        {/* SOS feedback banner — styled, in-app, honest. Replaces the
            old raw system dialogs for SOS results. */}
        {sosBanner && (
          <View style={[styles.sosBanner, sosBanner.kind === 'success' ? styles.sosBannerSuccess : styles.sosBannerError]}>
            <Text style={styles.sosBannerText}>{sosBanner.text}</Text>
            {sosBanner.kind === 'error' ? (
              <View style={styles.sosBannerActions}>
                <TouchableOpacity
                  // L-17: Retry used to call sendSOSAlert directly,
                  // bypassing the confirmation dialog the main SOS
                  // button shows — a retry is still a live SOS to
                  // family and guardians, so it asks first too.
                  onPress={() => {
                    setSosBanner(null);
                    void handleSOSPress();
                  }}
                >
                  <Text style={styles.sosBannerAction}>Retry</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={sendSOSviaSMS}>
                  <Text style={styles.sosBannerAction}>Send via SMS</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => setSosBanner(null)}>
                  <Text style={styles.sosBannerAction}>Dismiss</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <View style={styles.sosBannerActions}>
                <TouchableOpacity onPress={() => setSosBanner(null)}>
                  <Text style={styles.sosBannerAction}>OK</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        )}

        {/* D5 queued-SOS pill: persistent (unlike the banner, which
            dismisses) so an unsent SOS stays visible until it is
            delivered, expires, or the user retries it now. */}
        {queuedSOS && (
          <View style={[styles.sosBanner, styles.queuedBanner]}>
            <Text style={styles.sosBannerText}>
              SOS queued — it never reached SafeLife. It will auto-send when the network returns.
            </Text>
            <View style={styles.sosBannerActions}>
              <TouchableOpacity onPress={() => flushPendingSOS(true)}>
                <Text style={styles.sosBannerAction}>Retry now</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={sendSOSviaSMS}>
                <Text style={styles.sosBannerAction}>Send via SMS</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => void handleCancelQueuedSOS()}>
                <Text style={styles.sosBannerAction}>Cancel SOS</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* M-14: voice/shake cancel window — a 10 s countdown with a
            Cancel button. Nothing is sent until it lapses; tapping
            Cancel (or the SOS button, which supersedes it) stops it. */}
        {pendingTrigger && (
          <View style={[styles.sosBanner, styles.queuedBanner]}>
            <Text style={styles.sosBannerText}>
              {pendingTrigger.source === 'voice' ? 'Voice trigger heard' : 'Shake trigger detected'}
              {` — sending SOS in ${pendingTrigger.secondsLeft}s. Tap Cancel if this was a false alarm.`}
            </Text>
            <View style={styles.sosBannerActions}>
              <TouchableOpacity onPress={cancelPendingTrigger}>
                <Text style={styles.sosBannerAction}>Cancel SOS</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* SOS Core — one solid red button, the screen's signature
            element. No tilt, no pulse, no gradient: a critical control
            sits still, and the press is a 0.97 scale in 100ms. */}
        <View style={styles.sosWrap}>
          <View style={styles.sosRing} pointerEvents="none" />
          <Reanimated.View style={[styles.sosCircle, sosStyle]}>
            <TouchableOpacity
              onPress={handleSOSPress}
              onPressIn={() => {
                sosScale.value = withTiming(0.97, { duration: 100 });
              }}
              onPressOut={() => {
                sosScale.value = withTiming(1, { duration: 100 });
              }}
              activeOpacity={1}
              style={styles.sosTouch}
              accessibilityRole="button"
              accessibilityLabel="Send SOS alert"
            >
              <Text style={styles.sosButtonText}>SOS</Text>
            </TouchableOpacity>
          </Reanimated.View>
          <Text style={styles.sosButtonSub}>Tap to review an emergency alert before sending</Text>
          {/* P5: retry-ladder progress — shown while an SOS send is
              working through its attempts. */}
          {sosAttempt && (
            <Text style={styles.voiceStatusText}>
              {`Sending SOS… attempt ${sosAttempt.attempt} of ${sosAttempt.total}`}
            </Text>
          )}
          {/* D28 voice trigger status — honest states only: the
              native recognizer exists in the release build, not
              in Expo Go, and the line says so instead of faking
              a listening state. */}
          <Text style={styles.voiceStatusText}>
            {voiceStatus === 'listening'
              ? 'Voice trigger on — say "help help"'
              : voiceStatus === 'denied'
                ? 'Voice trigger off — microphone permission needed'
                : voiceStatus === 'unavailable'
                  ? 'Voice trigger needs the installed app build'
                  : 'Voice trigger paused'}
          </Text>
        </View>

        {/* Live location card */}
        <View>
          <Card style={styles.locationCard}>
            <View style={styles.cardHeader}>
              <Ionicons name="location" size={20} color={Theme.colors.primary} />
              <View style={styles.cardTitleBox}>
                <Text style={styles.cardTitle}>Live Location</Text>
                <Text style={styles.cardSubTitle}>Current Zone</Text>
              </View>
              <StatusPill label={isMoving ? 'Moving' : 'Steady'} color={isMoving ? Theme.colors.warning : Theme.colors.primaryContainer} />
            </View>
            <View style={styles.coordsRow}>
              <View style={styles.coordBox}>
                <Text style={styles.coordLabel}>Latitude</Text>
                <Text style={styles.coordValue}>{lat}°</Text>
              </View>
              <View style={styles.coordBox}>
                <Text style={styles.coordLabel}>Longitude</Text>
                <Text style={styles.coordValue}>{lng}°</Text>
              </View>
              <View style={styles.coordBox}>
                <Text style={styles.coordLabel}>Battery</Text>
                <Text
                  style={[
                    styles.coordValue,
                    {
                      color: !batteryKnown
                        ? Theme.colors.onSurfaceVariant
                        : batteryLevel < 20
                          ? Theme.colors.errorText
                          : Theme.colors.successText,
                    },
                  ]}
                >
                  {/* Unknown is "—", never a fabricated 0% in red. */}
                  {batteryKnown ? `${batteryLevel}%` : '—'}
                  {batteryKnown && batteryCharging && (
                    <Ionicons
                      name="flash"
                      size={12}
                      color={batteryLevel < 20 ? Theme.colors.errorText : Theme.colors.successText}
                    />
                  )}
                </Text>
              </View>
            </View>
            {locationError && (
              <View style={styles.locationErrorBox}>
                <View style={styles.locationErrorRow}>
                  <Ionicons name="alert-circle-outline" size={16} color={Theme.colors.error} />
                  <Text style={styles.locationErrorText}>{locationError}</Text>
                </View>
                <TouchableOpacity
                  style={styles.enableLocationBtn}
                  onPress={handleEnableLocation}
                  activeOpacity={0.8}
                >
                  <Ionicons name="location-outline" size={14} color={Theme.colors.primary} />
                  <Text style={styles.enableLocationText}>Enable location</Text>
                </TouchableOpacity>
              </View>
            )}
          </Card>
        </View>

        {/* Quick actions */}
        <View style={styles.actionsGrid}>
          {[
            { icon: 'call', label: 'Call', action: () => void handleCallEmergency() },
            { icon: 'share-social', label: 'Share', action: handleShareLocation },
            {
              icon: 'map',
              label: 'Map',
              // In-app map tab: the old Google Maps link needed a GPS
              // fix first and left the app; the tab has its own fix
              // and default centre, so no guard is needed here.
              action: () => dispatchSync(CommonActions.navigate('map')),
            },
            { icon: 'navigate', label: 'Rescue', action: handleNavigateNearest },
          ].map((item, idx) => (
            <TouchableOpacity
              key={idx}
              style={styles.actionItem}
              onPress={item.action}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel={item.label}
            >
              <View style={styles.actionIconBox}>
                <Ionicons name={item.icon as any} size={22} color={Theme.colors.onSurface} />
              </View>
              <Text style={styles.actionLabel}>{item.label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* D16: Journey Guardian — share a trip, contacts follow live */}
        <View>
          <JourneyCard
            places={rankedPlaces}
            journey={journey}
            distanceRemainingM={journeyDistanceM}
            busy={journeyBusy}
            onStart={startJourney}
            onShare={shareJourney}
            onArrived={() => endActiveJourney('arrived')}
            onCancel={() => endActiveJourney('cancelled')}
            onCheckIn={answerJourneyCheckIn}
            checkInBusy={checkInBusy}
          />
        </View>

        {/* D19: Guardian Network — onboarding + availability */}
        <View>
          <GuardianCard guardian={guardian} onOpen={() => router.push('/guardian')} />
        </View>

        {/* D14: in-app walking route to the nearest-best safe place */}
        {lat !== 'Loading...' && rankedPlaces.length > 0 && (
          <View style={styles.routeSection}>
            <SectionHeader
              icon={<Ionicons name="map-outline" size={18} color={Theme.colors.primary} />}
              title="Route to safety"
            />
            {routeState === 'ready' && route && routePlace ? (
              <Suspense
                fallback={
                  <Card style={styles.scanningCard}>
                    <ActivityIndicator size="small" color={Theme.colors.primary} />
                    <Text style={styles.scanningText}>Loading route map…</Text>
                  </Card>
                }
              >
                <RouteMap
                  distanceM={route.distanceM}
                  durationS={route.durationS}
                  destinationName={routePlace.name}
                  isBest
                  safety={routeSafety ?? undefined}
                  directionsUrl={`https://www.google.com/maps/dir/?api=1&destination=${routePlace.lat},${routePlace.lng}`}
                  onOpenExternal={() =>
                    Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${routePlace.lat},${routePlace.lng}`)
                  }
                />
              </Suspense>
            ) : routeState === 'error' ? (
              <Card style={styles.scanningCard}>
                <Text style={styles.scanningText}>Walking route unavailable right now.</Text>
                <TouchableOpacity
                  onPress={() =>
                    routePlace &&
                    Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${routePlace.lat},${routePlace.lng}`)
                  }
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Text style={styles.retryText}>Open in Google Maps</Text>
                </TouchableOpacity>
              </Card>
            ) : (
              <Card style={styles.scanningCard}>
                <ActivityIndicator size="small" color={Theme.colors.primary} />
                <Text style={styles.scanningText}>Finding your walking route…</Text>
              </Card>
            )}
          </View>
        )}

        {/* Police radar */}
        <View>
          <SectionHeader
            icon={<Ionicons name="shield-outline" size={18} color={Theme.colors.primary} />}
            title="Police nearby · 20 km"
          />
          {policeStations.length > 0 ? (
            policeStations.map((station: any, idx: number) => {
              const bearing = calculateBearing(parseFloat(lat), parseFloat(lng), station.lat, station.lng);
              const direction = getCardinalDirection(bearing);
              // One labelled distance per surface: the fetch-time
              // straight-line distanceKm (predict or Overpass alike)
              // — never the per-render live haversine, which drifted
              // 419 → 429 m as GPS settled, and never mixed with the
              // route card's road distance. The "straight-line" label
              // rides in PoliceStationCard.
              const distKm =
                typeof station.distanceKm === 'number' && Number.isFinite(station.distanceKm)
                  ? station.distanceKm
                  : null;
              const displayDist =
                distKm !== null
                  ? distKm >= 1
                    ? `${distKm.toFixed(1)} km`
                    : `${Math.round(distKm * 1000)} m`
                  : '—';
              return (
                <PoliceStationCard
                  key={`${station.id}-${idx}`}
                  name={station.name}
                  phone={station.phone}
                  distanceLabel={displayDist}
                  direction={direction}
                  lat={station.lat}
                  lng={station.lng}
                  safety={station.safety}
                />
              );
            })
          ) : (
            <TouchableOpacity
              activeOpacity={0.85}
              onPress={() => dispatchSync(CommonActions.navigate('map'))}
            >
              <Card style={styles.bannerCard}>
                <Ionicons name="shield-outline" size={20} color={Theme.colors.primary} />
                <Text style={styles.bannerText}>Nearest: {nearestStation}</Text>
              </Card>
            </TouchableOpacity>
          )}
        </View>

        {/* Safe hubs */}
        {lat !== 'Loading...' && (
          <View style={styles.hubsSection}>
            <SectionHeader
              icon={<Ionicons name="shield-half" size={18} color={Theme.colors.primary} />}
              title="Nearby safe hubs"
            />
            {cachedSafePlaces.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.hubsRow}
              >
                {rankSafePlaces(cachedSafePlaces, parseFloat(lat), parseFloat(lng))
                  .slice(0, 25)
                  .map((place, index) => (
                    <SafeHubCard key={`${place.id}-${index}`} place={place} />
                  ))}
              </ScrollView>
            ) : safePlacesState === 'error' || safePlacesState === 'empty' ? (
              <Card style={styles.scanningCard}>
                <Text style={styles.scanningText}>
                  {safePlacesState === 'error'
                    ? 'Safe areas could not be loaded. Check your internet connection.'
                    : 'No safe areas found within 10 km.'}
                </Text>
                <TouchableOpacity
                  onPress={() => fetchSafePlacesCache(lat, lng, true)}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Text style={styles.retryText}>Retry</Text>
                </TouchableOpacity>
              </Card>
            ) : (
              <Card style={styles.scanningCard}>
                <ActivityIndicator size="small" color={Theme.colors.primary} />
                <Text style={styles.scanningText}>Scanning 10 km radius for safe areas…</Text>
              </Card>
            )}
          </View>
        )}

      </ScrollView>

      {/* Loading overlay */}
      {isLoading && (
        <View style={styles.loader}>
          <ActivityIndicator size="large" color={Theme.colors.primary} />
          <Text style={styles.loaderText}>Activating SOS…</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#08111F' },
  // Bottom breathing room only — the tab layout's sceneStyle already
  // ends this scroll view at the bar's top edge (104 px), so no
  // clearance padding is needed here.
  scrollContent: { paddingHorizontal: 20, paddingTop: 34, paddingBottom: 24 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 },
  headerTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  brandTitle: { ...Theme.type.title2, fontSize: 24, color: '#F7FAFF' },
  intro: { marginBottom: 14, gap: 5 },
  eyebrow: { ...Theme.type.caption2, fontWeight: '700', letterSpacing: 1.6, color: '#78DCE8' },
  introTitle: { ...Theme.type.title2, fontSize: 24, lineHeight: 30, color: '#F7FAFF' },
  introSub: { ...Theme.type.footnote, color: '#A6B5C8', lineHeight: 19, maxWidth: 340 },
  badgeRow: { alignItems: 'flex-start', marginBottom: 4 },
  sosWrap: { height: 264, alignItems: 'center', justifyContent: 'center', gap: 10, marginBottom: 16 },
  sosRing: {
    position: 'absolute',
    width: 224,
    height: 224,
    borderRadius: 112,
    borderWidth: 1,
    borderColor: 'rgba(255, 92, 105, 0.32)',
  },
  sosCircle: {
    width: 192,
    height: 192,
    borderRadius: 96,
    backgroundColor: '#D92F45',
    borderWidth: 6,
    borderColor: 'rgba(255,255,255,0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sosTouch: { flex: 1, width: '100%', alignItems: 'center', justifyContent: 'center', borderRadius: 96 },
  sosButtonText: { fontSize: 42, fontWeight: '800', color: '#FFFFFF', letterSpacing: 1.2 },
  sosButtonSub: { ...Theme.type.caption1, color: '#A6B5C8', textAlign: 'center', paddingHorizontal: 12 },
  voiceStatusText: { ...Theme.type.footnote, color: Theme.colors.onSurfaceVariant, marginTop: 2 },
  locationCard: { padding: 16, marginBottom: 18, backgroundColor: '#101C2D', borderColor: 'rgba(255,255,255,0.08)' },
  cardHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 14, gap: 12 },
  cardTitleBox: { flex: 1 },
  cardTitle: { ...Theme.type.headline, fontSize: 17, color: Theme.colors.onSurface },
  cardSubTitle: { ...Theme.type.body, fontSize: 12, color: Theme.colors.onSurfaceVariant, marginTop: 2 },
  coordsRow: { flexDirection: 'row', gap: 10 },
  coordBox: {
    flex: 1,
    backgroundColor: '#0B1524',
    padding: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.07)',
  },
  coordLabel: { ...Theme.type.caption2, fontWeight: '600', color: Theme.colors.onSurfaceVariant, marginBottom: 5 },
  coordValue: { ...Theme.type.headline, fontSize: 13, color: Theme.colors.onSurface },
  locationErrorBox: {
    marginTop: 14,
    backgroundColor: Theme.colors.errorContainer,
    borderWidth: 1,
    borderColor: Theme.colors.error,
    borderRadius: 14,
    padding: 12,
    gap: 10,
  },
  locationErrorRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  locationErrorText: { flex: 1, ...Theme.type.body, fontSize: 12, lineHeight: 17, color: Theme.colors.onSurface },
  enableLocationBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: Theme.colors.primaryContainer,
  },
  enableLocationText: { ...Theme.type.caption1, fontWeight: '600', color: Theme.colors.primaryText },
  actionsGrid: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 22, paddingHorizontal: 4 },
  actionItem: { alignItems: 'center', gap: 8 },
  actionIconBox: {
    width: 52,
    height: 52,
    borderRadius: 17,
    backgroundColor: '#152238',
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionLabel: { ...Theme.type.caption2, fontWeight: '600', color: Theme.colors.onSurface },
  bannerCard: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16, marginBottom: 8 },
  routeSection: { marginBottom: 10 },
  bannerText: { ...Theme.type.body, fontSize: 13, color: Theme.colors.onSurface, flex: 1 },
  hubsSection: { marginTop: 6 },
  hubsRow: { gap: 12, paddingBottom: 8, paddingRight: 20 },
  scanningCard: { paddingVertical: 30, alignItems: 'center', gap: 12 },
  scanningText: { ...Theme.type.caption1, color: Theme.colors.onSurfaceVariant, fontSize: 12 },
  retryText: { ...Theme.type.caption1, fontWeight: '600', color: Theme.colors.primaryText, fontSize: 13 },
  loader: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0,0,0,0.85)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 100,
    gap: 16,
  },
  loaderText: { ...Theme.type.headline, color: '#FFFFFF', fontSize: 14 },
  sosBanner: { borderRadius: 16, padding: 14, marginBottom: 14 },
  queuedBanner: { backgroundColor: Theme.colors.warningContainer },
  sosBannerSuccess: { backgroundColor: Theme.colors.successContainer },
  sosBannerError: { backgroundColor: Theme.colors.errorContainer },
  sosBannerText: { ...Theme.type.body, fontSize: 13, lineHeight: 18, color: Theme.colors.onSurface },
  sosBannerActions: { flexDirection: 'row', gap: 18, marginTop: 10 },
  sosBannerAction: { ...Theme.type.caption1, fontSize: 12, color: Theme.colors.primaryText, fontWeight: 'bold' },
});

