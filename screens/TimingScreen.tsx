// screens/TimingScreen.tsx
import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  StyleSheet,
  Text,
  View,
  Button,
  FlatList,
  ActivityIndicator,
} from "react-native";
import * as Location from "expo-location";
import { useAuth } from "../lib/AuthContext";
import { supabase } from "../lib/supabase";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import type { RootStackParamList } from "../App";

// ============================================================
// API Configuration
// ============================================================
// TODO: Update this to your backend URL (your LAN IP when testing locally)
const API_BASE_URL = "http://192.168.1.153:3000/api";

// ============================================================
// Lap Detection Constants
// ============================================================
const MAX_ACCURACY_M = 25;        // Ignore crossings when GPS accuracy > this
const MIN_SPEED_MPS = 5;          // Ignore crossings when speed < this (m/s)
const CROSSING_COOLDOWN_MS = 8000; // Minimum time between accepted crossings
const MIN_LAP_MS = 30000;         // Minimum lap duration (30 seconds)
const LINE_CORRIDOR_M = 30;       // Both points must be within this distance of SF line

// ============================================================
// Types
// ============================================================

type TrackPoint = {
  id: string;
  timestamp: number;
  latitude: number;
  longitude: number;
  speed: number | null;
  accuracy: number | null;
  heading: number | null;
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

// ============================================================
// Database Row Types
// ============================================================

/** Row from public.tracks table */
type TrackRow = {
  id: string;
  name: string;
  timing_enabled: boolean | null;
  sf_p1_lat: number | null;
  sf_p1_lng: number | null;
  sf_p2_lat: number | null;
  sf_p2_lng: number | null;
  default_layout_id: string | null;
};

/** Row from public.track_layouts table */
type TrackLayoutRow = {
  id: string;
  name: string;
  sf_p1_lat: number | null;
  sf_p1_lng: number | null;
  sf_p2_lat: number | null;
  sf_p2_lng: number | null;
};

// ============================================================
// App State Types
// ============================================================

/** Track info for display */
type TrackInfo = {
  name: string;
  timingEnabled: boolean;
};

/** Layout info for display */
type LayoutInfo = {
  id: string;
  name: string;
};

/** Start/Finish line coordinates */
type StartFinishLine = {
  p1: { lat: number; lng: number };
  p2: { lat: number; lng: number };
};

// ============================================================
// Geo Helpers
// ============================================================

/**
 * Equirectangular projection to XY meters relative to a reference latitude.
 * Good enough for small distances (track scale).
 */
function toXYMeters(
  lat: number,
  lng: number,
  refLat: number
): { x: number; y: number } {
  const R = 6371000; // Earth radius in meters
  const latRad = (lat * Math.PI) / 180;
  const refLatRad = (refLat * Math.PI) / 180;
  const lngRad = (lng * Math.PI) / 180;

  const x = R * lngRad * Math.cos(refLatRad);
  const y = R * latRad;

  return { x, y };
}

/**
 * Distance from point P to line segment AB in meters.
 * Uses projected XY coordinates.
 */
function distancePointToSegmentMeters(
  p: { lat: number; lng: number },
  a: { lat: number; lng: number },
  b: { lat: number; lng: number }
): number {
  const refLat = (a.lat + b.lat) / 2;

  const pXY = toXYMeters(p.lat, p.lng, refLat);
  const aXY = toXYMeters(a.lat, a.lng, refLat);
  const bXY = toXYMeters(b.lat, b.lng, refLat);

  // Vector AB
  const abX = bXY.x - aXY.x;
  const abY = bXY.y - aXY.y;

  // Vector AP
  const apX = pXY.x - aXY.x;
  const apY = pXY.y - aXY.y;

  const abLenSq = abX * abX + abY * abY;
  if (abLenSq === 0) {
    // A and B are the same point
    return Math.sqrt(apX * apX + apY * apY);
  }

  // Project P onto line AB, clamped to segment
  let t = (apX * abX + apY * abY) / abLenSq;
  t = Math.max(0, Math.min(1, t));

  const closestX = aXY.x + t * abX;
  const closestY = aXY.y + t * abY;

  const dx = pXY.x - closestX;
  const dy = pXY.y - closestY;

  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Check if both prev and curr points are within corridor distance of the SF segment.
 */
function segmentCorridorOk(
  prev: { lat: number; lng: number },
  curr: { lat: number; lng: number },
  sfLine: StartFinishLine,
  corridorM: number
): boolean {
  const distPrev = distancePointToSegmentMeters(prev, sfLine.p1, sfLine.p2);
  const distCurr = distancePointToSegmentMeters(curr, sfLine.p1, sfLine.p2);
  return distPrev <= corridorM && distCurr <= corridorM;
}

/**
 * Compute the direction of movement relative to the SF line normal.
 * Returns +1 or -1 for direction, or null if movement is too small to determine.
 */
function movementDirectionSign(
  prev: { lat: number; lng: number },
  curr: { lat: number; lng: number },
  sfLine: StartFinishLine
): number | null {
  const refLat = (sfLine.p1.lat + sfLine.p2.lat) / 2;

  // SF line direction vector (p1 -> p2)
  const p1XY = toXYMeters(sfLine.p1.lat, sfLine.p1.lng, refLat);
  const p2XY = toXYMeters(sfLine.p2.lat, sfLine.p2.lng, refLat);
  const sfDirX = p2XY.x - p1XY.x;
  const sfDirY = p2XY.y - p1XY.y;

  // Normal vector (perpendicular, rotate 90 degrees)
  const normalX = -sfDirY;
  const normalY = sfDirX;

  // Movement vector (prev -> curr)
  const prevXY = toXYMeters(prev.lat, prev.lng, refLat);
  const currXY = toXYMeters(curr.lat, curr.lng, refLat);
  const moveX = currXY.x - prevXY.x;
  const moveY = currXY.y - prevXY.y;

  // Dot product of movement with normal
  const dot = moveX * normalX + moveY * normalY;

  // If movement is very small, can't determine direction
  const moveMag = Math.sqrt(moveX * moveX + moveY * moveY);
  if (moveMag < 0.1) {
    return null;
  }

  return dot >= 0 ? 1 : -1;
}

// ============================================================
// General Helpers
// ============================================================

function formatMs(ms: number): string {
  const totalSeconds = ms / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  return `${minutes}:${seconds.toFixed(3).padStart(7, "0")}`;
}

/**
 * Check if all 4 S/F coordinate fields are present
 */
function hasValidSFCoords(row: {
  sf_p1_lat: number | null;
  sf_p1_lng: number | null;
  sf_p2_lat: number | null;
  sf_p2_lng: number | null;
}): boolean {
  return (
    row.sf_p1_lat != null &&
    row.sf_p1_lng != null &&
    row.sf_p2_lat != null &&
    row.sf_p2_lng != null
  );
}

/**
 * Build StartFinishLine from row with S/F coords
 */
function buildSFLine(row: {
  sf_p1_lat: number | null;
  sf_p1_lng: number | null;
  sf_p2_lat: number | null;
  sf_p2_lng: number | null;
}): StartFinishLine | null {
  if (!hasValidSFCoords(row)) return null;
  return {
    p1: { lat: row.sf_p1_lat!, lng: row.sf_p1_lng! },
    p2: { lat: row.sf_p2_lat!, lng: row.sf_p2_lng! },
  };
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
// Props (React Navigation)
// ============================================================

type Props = NativeStackScreenProps<RootStackParamList, "Timing">;

// ============================================================
// Component
// ============================================================

export default function TimingScreen({ route }: Props) {
  const { signOut } = useAuth();

  // Extract route params (from deep link)
  const { trackId, carId, conditions } = route.params ?? {};

  // Log parsed params for debugging
  useEffect(() => {
    console.log("DEEPLINK PARSED:", { trackId, carId, conditions });
  }, [trackId, carId, conditions]);

  // Deep link / setup state - initialized from route params
  const [selectedTrackId, setSelectedTrackId] = useState<string | undefined>(
    trackId
  );
  const [selectedCarId, setSelectedCarId] = useState<string | null>(
    carId || null
  );
  const [selectedConditions, setSelectedConditions] = useState<string | null>(
    conditions || null
  );

  // ============================================================
  // Track + Layout data state (loaded from Supabase)
  // ============================================================
  const [trackInfo, setTrackInfo] = useState<TrackInfo | null>(null);
  const [layoutInfo, setLayoutInfo] = useState<LayoutInfo | null>(null);
  const [startFinishLine, setStartFinishLine] = useState<StartFinishLine | null>(null);
  const [sfSource, setSfSource] = useState<"layout" | "track" | null>(null);
  const [trackLoading, setTrackLoading] = useState(true);
  const [trackError, setTrackError] = useState<string | null>(null);

  // ============================================================
  // Recording state
  // ============================================================
  const [hasPermission, setHasPermission] = useState<boolean | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [points, setPoints] = useState<TrackPoint[]>([]);
  const [laps, setLaps] = useState<Lap[]>([]);
  const [session, setSession] = useState<PhoneSession | null>(null);

  // Sync state
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncStatus, setLastSyncStatus] = useState<string | null>(null);

  const watcherRef = useRef<Location.LocationSubscription | null>(null);

  // ============================================================
  // Lap Detection Refs (robust gating)
  // ============================================================
  const lapStartTimeRef = useRef<number | null>(null);
  const lastAcceptedCrossingTimeRef = useRef<number | null>(null);
  const lockedDirectionSignRef = useRef<number | null>(null);

  // Store startFinishLine in a ref so the location callback can access the latest value
  const startFinishLineRef = useRef<StartFinishLine | null>(null);
  useEffect(() => {
    startFinishLineRef.current = startFinishLine;
  }, [startFinishLine]);

  // ============================================================
  // Update state when route params change (deep link while app running)
  // ============================================================
  useEffect(() => {
    const hasNewParams = trackId || carId || conditions;

    if (hasNewParams) {
      console.log("DEEPLINK APPLIED TO TIMING SCREEN:", {
        trackId,
        carId,
        conditions,
      });

      if (trackId) {
        setSelectedTrackId(trackId);
      }
      if (carId) {
        setSelectedCarId(carId);
      }
      if (conditions) {
        setSelectedConditions(conditions);
      }
    }
  }, [trackId, carId, conditions]);

  // ============================================================
  // Fetch track + layout data from Supabase when trackId changes
  // ============================================================
  const fetchTrackAndLayoutData = useCallback(async (id: string) => {
    console.log("TRACK FETCH: Loading track + layout data for:", id);
    setTrackLoading(true);
    setTrackError(null);
    setTrackInfo(null);
    setLayoutInfo(null);
    setStartFinishLine(null);
    setSfSource(null);

    try {
      // --------------------------------------------------------
      // 1. Fetch track row
      // --------------------------------------------------------
      const { data: trackRow, error: trackError } = await supabase
        .from("tracks")
        .select(
          "id, name, timing_enabled, sf_p1_lat, sf_p1_lng, sf_p2_lat, sf_p2_lng, default_layout_id"
        )
        .eq("id", id)
        .single();

      if (trackError) {
        console.error("TRACK FETCH ERROR:", trackError);
        setTrackError(`Failed to load track: ${trackError.message}`);
        return;
      }

      if (!trackRow) {
        setTrackError("Track not found");
        return;
      }

      console.log("TRACK FETCH SUCCESS:", trackRow);

      const track = trackRow as TrackRow;

      // Set track info
      setTrackInfo({
        name: track.name,
        timingEnabled: track.timing_enabled ?? false,
      });

      // If timing is not enabled, no need to fetch layout
      if (!track.timing_enabled) {
        console.log("TRACK TIMING DISABLED");
        setTrackLoading(false);
        return;
      }

      // --------------------------------------------------------
      // 2. Fetch default layout
      // --------------------------------------------------------
      let layoutRow: TrackLayoutRow | null = null;

      if (track.default_layout_id) {
        // Fetch by default_layout_id
        console.log("LAYOUT FETCH: Using default_layout_id:", track.default_layout_id);
        const { data, error } = await supabase
          .from("track_layouts")
          .select("id, name, sf_p1_lat, sf_p1_lng, sf_p2_lat, sf_p2_lng")
          .eq("id", track.default_layout_id)
          .single();

        if (error) {
          console.warn("LAYOUT FETCH ERROR (by id):", error);
          // Continue without layout, will use track defaults
        } else {
          layoutRow = data as TrackLayoutRow;
        }
      } else {
        // Fetch by is_default = true
        console.log("LAYOUT FETCH: Searching for is_default=true layout");
        const { data, error } = await supabase
          .from("track_layouts")
          .select("id, name, sf_p1_lat, sf_p1_lng, sf_p2_lat, sf_p2_lng")
          .eq("track_id", id)
          .eq("is_default", true)
          .single();

        if (error) {
          console.warn("LAYOUT FETCH ERROR (by is_default):", error);
          // Continue without layout, will use track defaults
        } else {
          layoutRow = data as TrackLayoutRow;
        }
      }

      if (layoutRow) {
        console.log("LAYOUT FETCH SUCCESS:", layoutRow);
        setLayoutInfo({
          id: layoutRow.id,
          name: layoutRow.name,
        });
      } else {
        console.log("LAYOUT: No default layout found, using track defaults");
      }

      // --------------------------------------------------------
      // 3. Compute effective S/F line
      // --------------------------------------------------------
      // Priority: layout overrides (if ALL 4 coords present) > track defaults

      let effectiveSF: StartFinishLine | null = null;
      let source: "layout" | "track" | null = null;

      // Try layout overrides first (only if ALL 4 fields are present)
      if (layoutRow && hasValidSFCoords(layoutRow)) {
        effectiveSF = buildSFLine(layoutRow);
        source = "layout";
        console.log("S/F LINE: Using layout overrides", effectiveSF);
      }
      // Fall back to track defaults
      else if (hasValidSFCoords(track)) {
        effectiveSF = buildSFLine(track);
        source = "track";
        console.log("S/F LINE: Using track defaults", effectiveSF);
      }
      // Neither has valid S/F
      else {
        console.log("S/F LINE: Neither layout nor track has valid coordinates");
      }

      setStartFinishLine(effectiveSF);
      setSfSource(source);
    } catch (err) {
      console.error("TRACK FETCH EXCEPTION:", err);
      setTrackError("Failed to load track data");
    } finally {
      setTrackLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedTrackId) {
      fetchTrackAndLayoutData(selectedTrackId);
    } else {
      // No trackId provided
      setTrackLoading(false);
      setTrackError("No track selected. Open this screen via a deep link with trackId.");
    }
  }, [selectedTrackId, fetchTrackAndLayoutData]);

  // ============================================================
  // Ask for location permission once
  // ============================================================
  useEffect(() => {
    (async () => {
      const { status } = await Location.requestForegroundPermissionsAsync();
      setHasPermission(status === "granted");
    })();
  }, []);

  // ============================================================
  // Derived: Can we start timing?
  // ============================================================
  const canTime = !!(
    trackInfo?.timingEnabled &&
    startFinishLine &&
    hasPermission
  );

  // ============================================================
  // Recording functions
  // ============================================================
  const startRecording = async () => {
    if (!hasPermission || !startFinishLine || !trackInfo) return;

    const startTime = Date.now();

    setPoints([]);
    setLaps([]);
    setLastSyncStatus(null);

    // Reset lap detection refs
    lapStartTimeRef.current = null;
    lastAcceptedCrossingTimeRef.current = null;
    lockedDirectionSignRef.current = null;

    setSession({
      id: `${startTime}`,
      trackName: trackInfo.name,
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
        const { latitude, longitude, speed, accuracy, heading } = loc.coords;
        const timestamp = loc.timestamp;

        const newPoint: TrackPoint = {
          id: `${timestamp}`,
          timestamp,
          latitude,
          longitude,
          speed: speed ?? null,
          accuracy: accuracy ?? null,
          heading: heading ?? null,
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

          // Get current S/F line from ref
          const sfLine = startFinishLineRef.current;
          if (!sfLine) return updatedPoints;

          if (prevPoints.length > 0) {
            const last = prevPoints[prevPoints.length - 1];

            const t = getIntersectionT(
              { lat: last.latitude, lng: last.longitude },
              { lat: newPoint.latitude, lng: newPoint.longitude },
              sfLine.p1,
              sfLine.p2
            );

            if (t !== null) {
              const crossingTime = interpolateCrossingTime(last, newPoint, t);

              // ========================================
              // ROBUST LAP DETECTION GATING
              // ========================================

              // Gate 1: GPS accuracy check
              if (newPoint.accuracy === null || newPoint.accuracy > MAX_ACCURACY_M) {
                console.log(`CROSSING REJECTED: Poor accuracy (${newPoint.accuracy?.toFixed(1) ?? "null"}m > ${MAX_ACCURACY_M}m)`);
                return updatedPoints;
              }

              // Gate 2: Speed check
              if (newPoint.speed === null || newPoint.speed < MIN_SPEED_MPS) {
                console.log(`CROSSING REJECTED: Speed too low (${newPoint.speed?.toFixed(1) ?? "null"} m/s < ${MIN_SPEED_MPS} m/s)`);
                return updatedPoints;
              }

              // Gate 3: Corridor check - both points must be near the SF line
              const prev = { lat: last.latitude, lng: last.longitude };
              const curr = { lat: newPoint.latitude, lng: newPoint.longitude };
              if (!segmentCorridorOk(prev, curr, sfLine, LINE_CORRIDOR_M)) {
                console.log(`CROSSING REJECTED: Outside corridor (>${LINE_CORRIDOR_M}m from line)`);
                return updatedPoints;
              }

              // Gate 4: Cooldown check
              if (
                lastAcceptedCrossingTimeRef.current !== null &&
                crossingTime - lastAcceptedCrossingTimeRef.current < CROSSING_COOLDOWN_MS
              ) {
                console.log(`CROSSING REJECTED: Cooldown (${((crossingTime - lastAcceptedCrossingTimeRef.current) / 1000).toFixed(1)}s < ${CROSSING_COOLDOWN_MS / 1000}s)`);
                return updatedPoints;
              }

              // Gate 5: Direction lock check
              const dirSign = movementDirectionSign(prev, curr, sfLine);
              if (lockedDirectionSignRef.current !== null && dirSign !== null) {
                if (dirSign !== lockedDirectionSignRef.current) {
                  console.log(`CROSSING REJECTED: Wrong direction (${dirSign} vs locked ${lockedDirectionSignRef.current})`);
                  return updatedPoints;
                }
              }

              // ========================================
              // CROSSING ACCEPTED - Process lap logic
              // ========================================

              setLaps((prevLaps) => {
                // First crossing: prime the lap start
                if (lapStartTimeRef.current === null) {
                  lapStartTimeRef.current = crossingTime;
                  lastAcceptedCrossingTimeRef.current = crossingTime;
                  // Lock direction if we can determine it
                  if (dirSign !== null) {
                    lockedDirectionSignRef.current = dirSign;
                  }
                  console.log(`CROSSING ACCEPTED: PRIME (lap start set, direction=${dirSign})`);
                  return prevLaps;
                }

                // Check minimum lap time
                const durationMs = crossingTime - lapStartTimeRef.current;
                if (durationMs < MIN_LAP_MS) {
                  console.log(`CROSSING REJECTED: Lap too short (${(durationMs / 1000).toFixed(1)}s < ${MIN_LAP_MS / 1000}s)`);
                  // Do NOT update lapStartTimeRef - wait for a valid lap
                  return prevLaps;
                }

                // ========================================
                // CREATE NEW LAP
                // ========================================
                const startTimeLap = lapStartTimeRef.current;
                const endTimeLap = crossingTime;

                // Update refs for next lap
                lapStartTimeRef.current = crossingTime;
                lastAcceptedCrossingTimeRef.current = crossingTime;
                // Update direction lock if determined
                if (dirSign !== null) {
                  lockedDirectionSignRef.current = dirSign;
                }

                const index = prevLaps.length + 1;
                const newLap: Lap = {
                  id: `${endTimeLap}`,
                  index,
                  startTime: startTimeLap,
                  endTime: endTimeLap,
                  durationMs,
                };

                console.log(
                  `CROSSING ACCEPTED: LAP ${index} - ${formatMs(durationMs)}`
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
    if (!session || !selectedTrackId) return null;

    return {
      trackId: selectedTrackId,
      carId: selectedCarId,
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

  // ============================================================
  // Render: Loading track data
  // ============================================================
  if (trackLoading) {
    return (
      <View style={styles.container}>
        <ActivityIndicator size="large" color="#0ea5e9" />
        <Text style={styles.loadingText}>Loading track data...</Text>
      </View>
    );
  }

  // ============================================================
  // Render: Track error or no trackId
  // ============================================================
  if (trackError || !selectedTrackId) {
    return (
      <View style={styles.container}>
        <View style={styles.header}>
          <Text style={styles.title}>Trackmate Timing</Text>
          <Button title="Sign Out" onPress={handleSignOut} color="#64748b" />
        </View>
        <View style={styles.errorContainer}>
          <Text style={styles.errorText}>
            {trackError || "No track selected"}
          </Text>
          <Text style={styles.errorHint}>
            Open this screen via a deep link with a valid trackId.
          </Text>
        </View>
      </View>
    );
  }

  // ============================================================
  // Render: Timing not available for this track
  // ============================================================
  if (!trackInfo?.timingEnabled || !startFinishLine) {
    return (
      <View style={styles.container}>
        <View style={styles.header}>
          <Text style={styles.title}>Trackmate Timing</Text>
          <Button title="Sign Out" onPress={handleSignOut} color="#64748b" />
        </View>

        <Text style={styles.subtitle}>Track: {trackInfo?.name || "Unknown"}</Text>
        {layoutInfo && (
          <Text style={styles.layoutLabel}>Layout: {layoutInfo.name}</Text>
        )}

        <View style={styles.unavailableContainer}>
          <Text style={styles.unavailableIcon}>🚧</Text>
          <Text style={styles.unavailableTitle}>
            Timing not available for this track yet
          </Text>
          <Text style={styles.unavailableText}>
            {!trackInfo?.timingEnabled
              ? "Timing is not enabled for this track."
              : "The start/finish line coordinates are not set."}
          </Text>
        </View>

        {/* Debug: Show track config */}
        <View style={styles.configBox}>
          <Text style={styles.configLabel}>Track Config:</Text>
          <Text style={styles.configText}>
            Track ID: {selectedTrackId?.substring(0, 8)}...
          </Text>
          <Text style={styles.configText}>
            Timing Enabled: {trackInfo?.timingEnabled ? "Yes" : "No"}
          </Text>
          <Text style={styles.configText}>
            Layout: {layoutInfo?.name || "None"}
          </Text>
          <Text style={styles.configText}>
            S/F Line: {startFinishLine ? `From ${sfSource}` : "Not configured"}
          </Text>
        </View>
      </View>
    );
  }

  // ============================================================
  // Render: Location permission check
  // ============================================================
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

  // ============================================================
  // Render: Main timing UI
  // ============================================================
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

      <Text style={styles.subtitle}>Track: {trackInfo.name}</Text>
      {layoutInfo && (
        <Text style={styles.layoutLabel}>Layout: {layoutInfo.name}</Text>
      )}

      {/* Debug: Show session config */}
      <View style={styles.configBox}>
        <Text style={styles.configLabel}>Session Config:</Text>
        <Text style={styles.configText}>
          Track ID: {selectedTrackId?.substring(0, 8)}...
        </Text>
        <Text style={styles.configText}>
          Car ID: {selectedCarId ? `${selectedCarId.substring(0, 8)}...` : "None"}
        </Text>
        <Text style={styles.configText}>
          Conditions: {selectedConditions || "Not set"}
        </Text>
        <Text style={styles.configText}>
          S/F Source: {sfSource || "Unknown"}
        </Text>
      </View>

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
        <Text style={styles.bestLap}>
          Best lap: {formatMs(bestLap.durationMs)}
        </Text>
      )}

      <View style={styles.buttonRow}>
        <Button
          title="Start Session"
          onPress={startRecording}
          disabled={isRecording || !canTime}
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
        <Text style={styles.emptyText}>
          No laps yet. Drive across the line.
        </Text>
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
            {item.speed ? (item.speed * 3.6).toFixed(1) : "?"} km/h |{" "}
            {item.accuracy ? `±${item.accuracy.toFixed(0)}m` : "?"}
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
    marginBottom: 2,
  },
  layoutLabel: {
    fontSize: 12,
    color: "#64748b",
    marginBottom: 8,
  },
  configBox: {
    width: "100%",
    backgroundColor: "#f1f5f9",
    borderRadius: 8,
    padding: 12,
    marginBottom: 12,
  },
  configLabel: {
    fontSize: 12,
    fontWeight: "600",
    color: "#64748b",
    marginBottom: 4,
  },
  configText: {
    fontSize: 11,
    color: "#475569",
    fontFamily: "monospace",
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
    marginTop: 12,
  },
  errorText: {
    fontSize: 16,
    color: "#ef4444",
    textAlign: "center",
    marginBottom: 16,
  },
  errorContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  errorHint: {
    fontSize: 14,
    color: "#64748b",
    textAlign: "center",
    marginTop: 8,
  },
  unavailableContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  unavailableIcon: {
    fontSize: 48,
    marginBottom: 16,
  },
  unavailableTitle: {
    fontSize: 18,
    fontWeight: "600",
    color: "#334155",
    textAlign: "center",
    marginBottom: 8,
  },
  unavailableText: {
    fontSize: 14,
    color: "#64748b",
    textAlign: "center",
    lineHeight: 20,
  },
});
