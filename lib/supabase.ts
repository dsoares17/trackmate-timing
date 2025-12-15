// lib/supabase.ts
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createClient } from "@supabase/supabase-js";

// ============================================================
// Supabase Configuration
// ============================================================
// TODO: Replace these with your actual Supabase project credentials
const SUPABASE_URL = "https://yngkofiovbvopgbxhgrv.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InluZ2tvZmlvdmJ2b3BnYnhoZ3J2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjQ5NzM0NjEsImV4cCI6MjA4MDU0OTQ2MX0.eEXG9t8qXS7PMKkTv0FNSgcR0i3fmUY1vO7MaA6O2wI";

// Create Supabase client with AsyncStorage for session persistence
export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    storage: AsyncStorage,
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false, // Required for React Native
  },
});

