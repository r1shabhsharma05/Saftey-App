// Recording hooks for the SOS flow — the Expo app mounts
// StealthAudioRecorder + StealthCamera while an alert with an id is
// live and uploads 5 s evidence segments against that alert.
//
// STUB ONLY — this implementation records nothing. There is no native
// recording wired in yet (no plugin in pubspec, no permission flow,
// no upload path), and it must NOT be presented as working on a
// device. The interface is the seam: a real implementation replaces
// StubRecordingService without touching the SOS flow, which calls
// start() once the SOS has reached the server (an alertId exists)
// and stop() when the alert ends.
abstract class RecordingService {
  /// Begin capturing for [alertId]. A denied mic/camera must never
  /// throw — the SOS proceeds with that half missing.
  Future<void> start(String alertId);

  /// End capturing. Called when the alert is closed or cancelled.
  Future<void> stop();

  bool get isRecording;
}

class StubRecordingService implements RecordingService {
  bool _recording = false;

  @override
  bool get isRecording => _recording;

  @override
  Future<void> start(String alertId) async {
    // NOT device-proven: no recorder exists behind this call yet.
    // Kept as a no-op (never a throw) so the SOS flow is unaffected.
    _recording = true;
  }

  @override
  Future<void> stop() async {
    _recording = false;
  }
}
