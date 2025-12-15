// App.tsx
import React from "react";
import { View, Text, StyleSheet, ActivityIndicator } from "react-native";
import { AuthProvider, useAuth } from "./lib/AuthContext";
import AuthScreen from "./screens/AuthScreen";
import TimingScreen from "./screens/TimingScreen";

// ============================================================
// Root Component (handles auth state)
// ============================================================

function RootNavigator() {
  const { session, loading } = useAuth();

  // Show loading screen while checking auth state
  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#0ea5e9" />
        <Text style={styles.loadingText}>Loading...</Text>
      </View>
    );
  }

  // Show auth screen if not logged in
  if (!session) {
    return <AuthScreen />;
  }

  // Show timing screen if logged in
  return <TimingScreen />;
}

// ============================================================
// App Entry Point
// ============================================================

export default function App() {
  return (
    <AuthProvider>
      <RootNavigator />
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
  loadingText: {
    marginTop: 16,
    fontSize: 16,
    color: "#94a3b8",
  },
});
