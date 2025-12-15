// screens/TimingScreen.tsx
import React, { useState, useEffect, useRef } from "react";
import { StyleSheet, Text, View, Button, FlatList } from "react-native";
import * as Location from "expo-location";
import { useAuth } from "../lib/AuthContext";
import { supabase } from "../lib/supabase";

// ============================================================
// API Configuration
// ============================================================
// TODO: Update this to your backend URL (your LAN IP when testing locally)
const API_BASE_URL = "http://192.168.1.153:3000/api";

// ============================================================
// Track Configuration
// ============================================================
// TODO: Replace this with the real tracks.id UUID for Estoril from Supabase
// Query: SELECT id FROM public.tracks WHERE name ILIKE '%estoril%';
const ESTORIL_TRACK_ID = "5ce4cc34-502c-4a2d-b7ab-a1fdeb3c8b75";

// ============================================================
// Types
// ============================================================

type TrackPoint = {
  id: string;
  timestamp: number;
  latitude: number;
  longitude: number;
  speed: number | null;
};

type Lap = {
  id: string;
  index: number;
  startTime: number;
  endTime: number;
  durationMs: number;
};

type PhoneSession = {
  id: string;
  trackName: string;
  startTime: number;
  endTime?: number;
  laps: Lap[];
  rawPoints: TrackPoint[];
  samplingHz?: number;
  deviceModel?: string;
};

// Backend payload types
type LapPayload = {
  index: number;
  startTime: number;
  endTime: number;
  durationMs: number;
};

type PhoneSessionPayload = {
  trackId: string;
  carId: string | null;
  source: "phone_gps";
  accuracyTier: "phone";
  device: string | null;
  samplingHz: number | null;
  sessionStartedAt: number;
  sessionEndedAt: number;
  laps: LapPayload[];
};

// REAL S/F line for Estoril (from Google Earth coordinates)
const TRACK = {
  name: "Pista de teste",
  startFinish: {
    p1: { lat: 38.753889, lng: -9.204722 },
    p2: { lat: 38.754167, lng: -9.204722 },
  },
};

// ============================================================
// Helpers
// ============================================================

function formatMs(ms: number): string {
  const totalSeconds = ms / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  return `${minutes}:${seconds.toFixed(3).padStart(7, "0")}`;
}

/**
 * Compute intersection between segment A→B and C→D.
 * Returns t in [0,1] where A + t(B-A) is the intersection, or null if none.
 * We treat lng as x, lat as y.
 */
function getIntersectionT(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
  c: { lat: number; lng: number },
  d: { lat: number; lng: number }
): number | null {
  const ax = a.lng;
  const ay = a.lat;
  const bx = b.lng;
  const by = b.lat;
  const cx = c.lng;
  const cy = c.lat;
  const dx = d.lng;
  const dy = d.lat;

  const rX = bx - ax;
  const rY = by - ay;
  const sX = dx - cx;
  const sY = dy - cy;
  const cAX = cx - ax;
  const cAY = cy - ay;

  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-12) {
    // parallel or almost parallel
    return null;
  }

  const t = (cAX * sY - cAY * sX) / denom;
  const u = (cAX * rY - cAY * rX) / denom;

  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return t;
  }

  return null;
}

/**
 * Interpolate the exact crossing timestamp using the parametric t along prev→curr.
 */
function interpolateCrossingTime(
  prev: TrackPoint,
  curr: TrackPoint,
  t: number
): number {
  const t1 = prev.timestamp;
  const t2 = curr.timestamp;
  return t1 + t * (t2 - t1);
}

// ============================================================
// Component
// ============================================================

export default function TimingScreen() {
  const { signOut } = useAuth();

  const [hasPermission, setHasPermission] = useState<boolean | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [points, setPoints] = useState<TrackPoint[]>([]);
  const [laps, setLaps] = useState<Lap[]>([]);
  const [session, setSession] = useState<PhoneSession | null>(null);

  // Sync state
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncStatus, setLastSyncStatus] = useState<string | null>(null);

  const watcherRef = useRef<Location.LocationSubscription | null>(null);
  const lastCrossingTimeRef = useRef<number | null>(null);

  // Ask for location permission once
  useEffect(() => {
    (async () => {
      const { status } = await Location.requestForegroundPermissionsAsync();
      setHasPermission(status === "granted");
    })();
  }, []);

  const startRecording = async () => {
    if (!hasPermission) return;

    const startTime = Date.now();

    setPoints([]);
    setLaps([]);
    lastCrossingTimeRef.current = null;
    setLastSyncStatus(null); // Clear previous sync status
    setSession({
      id: `${startTime}`,
      trackName: TRACK.name,
      startTime,
      laps: [],
      rawPoints: [],
    });

    setIsRecording(true);

    watcherRef.current = await Location.watchPositionAsync(
      {
        accuracy: Location.Accuracy.BestForNavigation,
        timeInterval: 500, // target ~2 Hz, OS may throttle
        distanceInterval: 0,
      },
      (loc) => {
        const { latitude, longitude, speed } = loc.coords;
        const timestamp = loc.timestamp;

        const newPoint: TrackPoint = {
          id: `${timestamp}`,
          timestamp,
          latitude,
          longitude,
          speed: speed ?? null,
        };

        setPoints((prevPoints) => {
          const updatedPoints = [...prevPoints, newPoint];

          // Update session rawPoints mirror
          setSession((prevSession) =>
            prevSession
              ? {
                  ...prevSession,
                  rawPoints: [...prevSession.rawPoints, newPoint],
                }
              : prevSession
          );

          if (prevPoints.length > 0) {
            const last = prevPoints[prevPoints.length - 1];

            const t = getIntersectionT(
              { lat: last.latitude, lng: last.longitude },
              { lat: newPoint.latitude, lng: newPoint.longitude },
              TRACK.startFinish.p1,
              TRACK.startFinish.p2
            );

            if (t !== null) {
              const crossingTime = interpolateCrossingTime(last, newPoint, t);

              setLaps((prevLaps) => {
                const lastCrossing = lastCrossingTimeRef.current;

                // First crossing: set start reference only
                if (lastCrossing == null) {
                  lastCrossingTimeRef.current = crossingTime;
                  return prevLaps;
                }

                const startTimeLap = lastCrossing;
                const endTimeLap = crossingTime;
                const durationMs = endTimeLap - startTimeLap;

                lastCrossingTimeRef.current = crossingTime;

                const index = prevLaps.length + 1;
                const newLap: Lap = {
                  id: `${endTimeLap}`,
                  index,
                  startTime: startTimeLap,
                  endTime: endTimeLap,
                  durationMs,
                };

                console.log(
                  `LAP ${index} - ${formatMs(durationMs)} (start=${new Date(
                    startTimeLap
                  ).toISOString()}, end=${new Date(endTimeLap).toISOString()})`
                );

                // Also mirror in session
                setSession((prevSession) =>
                  prevSession
                    ? {
                        ...prevSession,
                        laps: [...prevSession.laps, newLap],
                      }
                    : prevSession
                );

                return [...prevLaps, newLap];
              });
            }
          }

          return updatedPoints;
        });
      }
    );
  };

  const stopRecording = () => {
    setIsRecording(false);
    if (watcherRef.current) {
      watcherRef.current.remove();
      watcherRef.current = null;
    }

    const endTime = Date.now();
    setSession((prev) =>
      prev
        ? {
            ...prev,
            endTime,
            samplingHz:
              prev.rawPoints.length > 1
                ? prev.rawPoints.length / ((endTime - prev.startTime) / 1000) ||
                  undefined
                : undefined,
          }
        : prev
    );
  };

  // Build backend-ready payload matching PhoneSessionPayload
  const buildExportPayload = (): PhoneSessionPayload | null => {
    if (!session) return null;

    return {
      // trackId must be a real UUID from public.tracks table in Supabase
      trackId: ESTORIL_TRACK_ID,
      carId: null, // No car selection yet
      source: "phone_gps",
      accuracyTier: "phone",
      device: "UNKNOWN_DEVICE", // Later: use expo-device or Platform
      samplingHz: session.samplingHz ?? null,
      sessionStartedAt: session.startTime,
      sessionEndedAt: session.endTime ?? Date.now(),
      laps: laps.map((lap) => ({
        index: lap.index,
        startTime: lap.startTime,
        endTime: lap.endTime,
        durationMs: lap.durationMs,
      })),
    };
  };

  // Submit session to Trackmate backend with authentication
  const submitSession = async () => {
    const payload = buildExportPayload();

    // Guard: no session or no laps
    if (!payload || payload.laps.length === 0) {
      console.log("No session or laps to sync");
      return;
    }

    setIsSyncing(true);
    setLastSyncStatus(null);

    try {
      // Get current session for access token
      const {
        data: { session: authSession },
      } = await supabase.auth.getSession();

      const accessToken = authSession?.access_token;

      if (!accessToken) {
        console.log("No access token available");
        setLastSyncStatus("Not authenticated");
        return;
      }

      console.log("Syncing session to:", `${API_BASE_URL}/phone-sessions`);
      console.log("Payload:", JSON.stringify(payload, null, 2));

      const res = await fetch(`${API_BASE_URL}/phone-sessions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(payload),
      });

      const responseText = await res.text();
      console.log("Response status:", res.status);
      console.log("Response body:", responseText);

      if (!res.ok) {
        setLastSyncStatus(`Error ${res.status}`);
        return;
      }

      // Try to parse JSON response
      try {
        const data = JSON.parse(responseText);
        if (data.ok) {
          setLastSyncStatus(
            `Synced (${data.lapsInserted ?? payload.laps.length} laps)`
          );
        } else {
          setLastSyncStatus("Error: Unknown");
        }
      } catch {
        // Response wasn't JSON but status was OK
        setLastSyncStatus("Synced");
      }
    } catch (error) {
      console.error("Network error syncing session:", error);
      setLastSyncStatus("Network error");
    } finally {
      setIsSyncing(false);
    }
  };

  const handleSignOut = async () => {
    try {
      await signOut();
    } catch (error) {
      console.error("Sign out error:", error);
    }
  };

  if (hasPermission === null) {
    return (
      <View style={styles.container}>
        <Text style={styles.loadingText}>Requesting location permission...</Text>
      </View>
    );
  }

  if (hasPermission === false) {
    return (
      <View style={styles.container}>
        <Text style={styles.errorText}>
          No location permission. Enable it in system settings.
        </Text>
        <View style={styles.buttonRow}>
          <Button title="Sign Out" onPress={handleSignOut} color="#ef4444" />
        </View>
      </View>
    );
  }

  const bestLap =
    laps.length > 0
      ? laps.reduce((best, lap) =>
          lap.durationMs < best.durationMs ? lap : best
        )
      : null;

  const canSync = !!session && laps.length > 0 && !isSyncing;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>Trackmate Timing</Text>
        <Button title="Sign Out" onPress={handleSignOut} color="#64748b" />
      </View>

      <Text style={styles.subtitle}>Track: {TRACK.name}</Text>

      <Text style={styles.info}>Points recorded: {points.length}</Text>
      <Text style={styles.info}>Laps detected: {laps.length}</Text>
      {session && (
        <Text style={styles.info}>
          Session duration:{" "}
          {session.endTime
            ? formatMs(session.endTime - session.startTime)
            : "running..."}
        </Text>
      )}
      {session?.samplingHz && (
        <Text style={styles.info}>
          Approx. sampling: {session.samplingHz.toFixed(2)} Hz
        </Text>
      )}
      {bestLap && (
        <Text style={styles.bestLap}>Best lap: {formatMs(bestLap.durationMs)}</Text>
      )}

      <View style={styles.buttonRow}>
        <Button
          title="Start Session"
          onPress={startRecording}
          disabled={isRecording}
        />
        <Button
          title="Stop Session"
          onPress={stopRecording}
          disabled={!isRecording}
        />
      </View>

      <View style={styles.buttonRow}>
        <Button
          title={isSyncing ? "Syncing..." : "Sync session to Trackmate"}
          onPress={submitSession}
          disabled={!canSync}
        />
      </View>

      {lastSyncStatus && (
        <Text style={styles.syncStatus}>Sync: {lastSyncStatus}</Text>
      )}

      <Text style={styles.sectionTitle}>Laps</Text>
      {laps.length === 0 ? (
        <Text style={styles.emptyText}>No laps yet. Drive across the line.</Text>
      ) : (
        <FlatList
          style={{ width: "100%" }}
          data={laps.slice().reverse()}
          keyExtractor={(lap) => lap.id}
          renderItem={({ item }) => (
            <Text style={styles.lapItem}>
              Lap {item.index}: {formatMs(item.durationMs)}
            </Text>
          )}
        />
      )}

      <Text style={styles.sectionTitle}>Last positions</Text>
      <FlatList
        style={{ width: "100%" }}
        data={points.slice(-10).reverse()}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => (
          <Text style={styles.pointItem}>
            {new Date(item.timestamp).toLocaleTimeString()} →{" "}
            {item.latitude.toFixed(5)}, {item.longitude.toFixed(5)} |{" "}
            {item.speed ? (item.speed * 3.6).toFixed(1) : "?"} km/h
          </Text>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#fff",
    alignItems: "center",
    justifyContent: "flex-start",
    padding: 16,
    paddingTop: 48,
  },
  header: {
    width: "100%",
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 8,
  },
  title: {
    fontSize: 22,
    fontWeight: "bold",
  },
  subtitle: {
    fontSize: 14,
    marginBottom: 16,
  },
  info: {
    fontSize: 14,
    marginBottom: 4,
  },
  bestLap: {
    fontSize: 16,
    fontWeight: "600",
    color: "#0ea5e9",
    marginBottom: 4,
  },
  buttonRow: {
    flexDirection: "row",
    gap: 12,
    marginVertical: 8,
  },
  syncStatus: {
    fontSize: 13,
    color: "#666",
    marginBottom: 8,
  },
  sectionTitle: {
    marginTop: 12,
    marginBottom: 4,
    fontWeight: "600",
    alignSelf: "flex-start",
  },
  emptyText: {
    alignSelf: "flex-start",
    fontStyle: "italic",
    marginBottom: 8,
  },
  lapItem: {
    alignSelf: "flex-start",
  },
  pointItem: {
    alignSelf: "flex-start",
    fontSize: 12,
  },
  loadingText: {
    fontSize: 16,
    color: "#666",
  },
  errorText: {
    fontSize: 16,
    color: "#ef4444",
    textAlign: "center",
    marginBottom: 16,
  },
});

