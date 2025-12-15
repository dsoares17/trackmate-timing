# Trackmate Timing — Deep Link Spec (Contract)

This document defines the deep link contract between:
- Trackmate Web (initiator)
- Trackmate Timing (receiver)

## Scheme + Host
- **Scheme:** `trackmate://`
- **Primary path:** `/timing`

## Canonical URL
trackmate://timing?trackId=<TRACK_ID>&carId=<CAR_ID>&conditions=<CONDITIONS>

## Parameters

### trackId (optional but recommended)
- **Type:** string
- **Meaning:** Track identifier to prefill the timing session.
- **Example:** `5ce4cc34-...`

### carId (optional)
- **Type:** string
- **Meaning:** Car identifier to prefill the timing session.

### conditions (optional)
- **Type:** string
- **Allowed values:** `dry` | `damp` | `wet`
- **Meaning:** Track condition preset.

## Behavior Requirements (Timing App)

1. **Cold start:** If the app is closed and opened via deep link, it must:
   - Navigate to the **Timing** screen (`TimingScreen`)
   - Parse query params and apply them to Timing state

2. **Warm start:** If the app is already running and receives the deep link, it must:
   - Navigate to the **Timing** screen
   - Update the Timing state with the new values immediately

3. **Auth gating:**
   - If the user is not authenticated, app may show Auth first
   - After login, app should land on Timing and apply the deep link params

## React Navigation Linking (Implementation Reference)

- Prefix: `trackmate://`
- Screen mapping:
  - `Timing` screen => `path: "timing"`
  - `Auth` screen => `path: "auth"`

Example URL:
trackmate://timing?trackId=AAA&carId=BBB&conditions=dry

## Test Commands

### iOS Simulator
xcrun simctl openurl booted "trackmate://timing?trackId=AAA&carId=BBB&conditions=dry"

### Real device
Open the URL from Notes / Safari / web button:
trackmate://timing?trackId=AAA&carId=BBB&conditions=dry