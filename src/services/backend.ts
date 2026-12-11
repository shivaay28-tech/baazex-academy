export function isSupabaseEnabled() {
  return Boolean(import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY)
}

/**
 * Data in MongoDB (through /api/data) instead of Supabase tables. Login stays on Supabase Auth,
 * so this needs Supabase configured as well. Must match the server's DATA_BACKEND setting.
 */
export function isMongoDataEnabled() {
  return isSupabaseEnabled() && import.meta.env.VITE_DATA_BACKEND === 'mongodb'
}
