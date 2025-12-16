// App.tsx
import React, { useEffect, useRef } from "react";
import { View, Text, StyleSheet, ActivityIndicator, Linking } from "react-native";
import {
  NavigationContainer,
  LinkingOptions,
  NavigationContainerRef,
  CommonActions,
} from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { AuthProvider, useAuth } from "./lib/AuthContext";
import AuthScreen from "./screens/AuthScreen";
import TimingScreen from "./screens/TimingScreen";

// ============================================================
// Navigation Types
// ============================================================

/**
 * Valid track conditions enum
 */
export type TrackConditions = "dry" | "damp" | "wet";

/**
 * Timing screen params from deep link
 * - trackId is required (must be present and non-empty)
 * - carId is optional
 * - conditions is optional enum: dry | damp | wet
 * - v is the deep link version (defaults to "1" if missing)
 */
export type TimingParams = {
  trackId: string;
  carId?: string;
  conditions?: TrackConditions;
  v?: string;
};

export type RootStackParamList = {
  Auth: undefined;
  Timing: TimingParams | undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();

// ============================================================
// Validation Helpers
// ============================================================

const VALID_CONDITIONS: TrackConditions[] = ["dry", "damp", "wet"];

function isValidConditions(value: string): value is TrackConditions {
  return VALID_CONDITIONS.includes(value as TrackConditions);
}

// ============================================================
// Pending Deep Link Storage (module-level for persistence across renders)
// ============================================================

let pendingDeepLinkParams: TimingParams | null = null;

export function setPendingDeepLinkParams(params: TimingParams | null) {
  console.log("DEEPLINK PENDING PARAMS SET:", params);
  pendingDeepLinkParams = params;
}

export function consumePendingDeepLinkParams(): TimingParams | null {
  const params = pendingDeepLinkParams;
  pendingDeepLinkParams = null;
  if (params) {
    console.log("DEEPLINK PENDING PARAMS CONSUMED:", params);
  }
  return params;
}

export function getPendingDeepLinkParams(): TimingParams | null {
  return pendingDeepLinkParams;
}

// ============================================================
// Linking Configuration
// ============================================================

const linking: LinkingOptions<RootStackParamList> = {
  prefixes: ["trackmate://"],
  config: {
    screens: {
      Timing: {
        path: "timing",
        parse: {
          // v param: default to "1" if missing
          v: (v: string) => v || "1",
          // trackId: pass through (required, validated at runtime)
          trackId: (trackId: string) => trackId,
          // carId: pass through (optional)
          carId: (carId: string) => carId,
          // conditions: validate and pass through
          conditions: (conditions: string) => {
            if (isValidConditions(conditions)) {
              return conditions;
            }
            console.warn("DEEPLINK: Invalid conditions value:", conditions);
            return undefined;
          },
        },
      },
      Auth: "auth",
    },
  },
  async getInitialURL() {
    const url = await Linking.getInitialURL();
    console.log("DEEPLINK URL RECEIVED (cold start):", url);
    return url;
  },
  subscribe(listener) {
    const subscription = Linking.addEventListener("url", ({ url }) => {
      console.log("DEEPLINK URL RECEIVED (warm start):", url);
      listener(url);
    });
    return () => subscription.remove();
  },
};

// ============================================================
// Loading Screen Component
// ============================================================

function LoadingScreen() {
  return (
    <View style={styles.loadingContainer}>
      <ActivityIndicator size="large" color="#0ea5e9" />
      <Text style={styles.loadingText}>Loading...</Text>
    </View>
  );
}

// ============================================================
// Navigation State Change Handler (for debugging)
// ============================================================

function onStateChange(state: any) {
  const currentRoute = state?.routes?.[state?.index];
  if (currentRoute) {
    console.log("DEEPLINK NAVIGATING TO:", currentRoute.name, "params:", currentRoute.params);
  }
}

// ============================================================
// Root Navigator
// ============================================================

function RootNavigator({
  navigationRef,
}: {
  navigationRef: React.RefObject<NavigationContainerRef<RootStackParamList> | null>;
}) {
  const { session, loading } = useAuth();
  const hasNavigatedRef = useRef(false);
  const prevSessionRef = useRef<boolean | null>(null);

  // Handle auth-based navigation using the ref (not hooks)
  useEffect(() => {
    if (loading || !navigationRef.current) {
      return;
    }

    const isLoggedIn = !!session;
    const wasLoggedIn = prevSessionRef.current;
    prevSessionRef.current = isLoggedIn;

    // Get current route safely via ref
    const state = navigationRef.current.getRootState();
    const currentRouteName = state?.routes?.[state?.index]?.name;
    const currentRouteParams = state?.routes?.[state?.index]?.params as
      | TimingParams
      | undefined;

    console.log("AUTH CHECK: session=", isLoggedIn, "route=", currentRouteName);

    // User is NOT logged in
    if (!isLoggedIn) {
      hasNavigatedRef.current = false;

      // If on Timing screen (arrived via deep link while logged out), save params and go to Auth
      if (currentRouteName === "Timing") {
        // Validate trackId before saving
        if (currentRouteParams?.trackId) {
          setPendingDeepLinkParams(currentRouteParams);
        } else {
          console.error("DEEPLINK ERROR: Missing required trackId in params");
        }
        console.log("AUTH CHECK: Not logged in, redirecting to Auth");
        navigationRef.current.dispatch(
          CommonActions.reset({
            index: 0,
            routes: [{ name: "Auth" }],
          })
        );
      }
      return;
    }

    // User IS logged in
    if (isLoggedIn && currentRouteName === "Auth" && !hasNavigatedRef.current) {
      hasNavigatedRef.current = true;

      // Check for pending deep link params
      const pendingParams = consumePendingDeepLinkParams();
      console.log("AUTH CHECK: Logged in, navigating to Timing with params:", pendingParams);

      navigationRef.current.dispatch(
        CommonActions.reset({
          index: 0,
          routes: [{ name: "Timing", params: pendingParams || undefined }],
        })
      );
    }
  }, [session, loading, navigationRef]);

  return (
    <>
      <Stack.Navigator screenOptions={{ headerShown: false }} initialRouteName="Auth">
        <Stack.Screen name="Auth" component={AuthScreen} />
        <Stack.Screen name="Timing" component={TimingScreen} />
      </Stack.Navigator>

      {/* Loading overlay while checking auth */}
      {loading && (
        <View style={styles.loadingOverlay}>
          <ActivityIndicator size="large" color="#0ea5e9" />
          <Text style={styles.loadingText}>Loading...</Text>
        </View>
      )}
    </>
  );
}

// ============================================================
// App Entry Point
// ============================================================

export default function App() {
  const navigationRef = useRef<NavigationContainerRef<RootStackParamList> | null>(null);

  return (
    <AuthProvider>
      <NavigationContainer
        ref={navigationRef}
        linking={linking}
        fallback={<LoadingScreen />}
        onStateChange={onStateChange}
        onReady={() => console.log("Navigation container ready")}
      >
        <RootNavigator navigationRef={navigationRef} />
      </NavigationContainer>
    </AuthProvider>
  );
}

// ============================================================
// Styles
// ============================================================

const styles = StyleSheet.create({
  loadingContainer: {
    flex: 1,
    backgroundColor: "#0f172a",
    alignItems: "center",
    justifyContent: "center",
  },
  loadingOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "#0f172a",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 999,
  },
  loadingText: {
    marginTop: 16,
    fontSize: 16,
    color: "#94a3b8",
  },
});
