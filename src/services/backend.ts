/** Supabase keys are present in this build. */
export function isSupabaseConfigured() {
  return Boolean(import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY)
}

/**
 * Sign-in through the academy's own MongoDB accounts (/api/data/auth) instead of Supabase Auth.
 * Profiles live in MongoDB, so this needs the MongoDB data backend too. Must match the server's AUTH_BACKEND.
 */
export function isMongoAuthEnabled() {
  return import.meta.env.VITE_AUTH_BACKEND === 'mongodb' && import.meta.env.VITE_DATA_BACKEND === 'mongodb'
}

/** Real accounts and shared data (Supabase or MongoDB), as opposed to the browser-only demo mode. */
export function isSupabaseEnabled() {
  return isSupabaseConfigured() || isMongoAuthEnabled()
}

/**
 * Data in MongoDB (through /api/data) instead of Supabase tables. Must match the server's DATA_BACKEND setting.
 */
export function isMongoDataEnabled() {
  return isSupabaseEnabled() && import.meta.env.VITE_DATA_BACKEND === 'mongodb'
}
