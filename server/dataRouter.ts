import { AuthError, isMongoBackend } from './auth.js'
import { handleDeleteCourse, handleGetCatalog, handleSaveCourse, handleSaveQuiz, handleSeedCatalog } from './data/catalog.js'
import { handleConsume } from './data/engine.js'
import { HttpError, json } from './data/http.js'
import {
  handleCompleteLesson,
  handleEnroll,
  handleGetProgress,
  handleSaveNote,
  handleSubmitQuiz,
  handleToggleSaved,
} from './data/progress.js'
import { handleGetMe, handleListUsers, handlePatchMe, handlePatchUser } from './data/users.js'
import { handleDatabaseHealth } from './db/health.js'
import { DatabaseConfigError, DatabaseUnavailableError, redactSecrets } from './db/mongo.js'
import {
  handleAdminSetPassword,
  handleChangePassword,
  handleConfirm,
  handleRecover,
  handleRefresh,
  handleReset,
  handleSignIn,
  handleSignOut,
  handleSignUp,
} from './login/accounts.js'
import { MailConfigError } from './login/mailer.js'
import { TokenConfigError } from './login/tokens.js'

/**
 * Single entry point for every MongoDB-backed endpoint: /api/data/<route>.
 * One Vercel function keeps the project inside the per-deployment function limit.
 */

type Handler = (request: Request) => Promise<Response>

/** Key: "<METHOD> <route>". */
const routes: Record<string, Handler> = {
  'GET me': handleGetMe,
  'PATCH me': handlePatchMe,
  'GET users': handleListUsers,
  'PATCH users': handlePatchUser,
  'GET catalog': handleGetCatalog,
  'POST catalog/seed': handleSeedCatalog,
  'PUT courses': handleSaveCourse,
  'DELETE courses': handleDeleteCourse,
  'PUT quizzes': handleSaveQuiz,
  'POST quizzes/submit': handleSubmitQuiz,
  'GET progress': handleGetProgress,
  'POST enrollments': handleEnroll,
  'POST enrollments/saved': handleToggleSaved,
  'POST lessons/complete': handleCompleteLesson,
  'PUT notes': handleSaveNote,
  'POST engine/consume': handleConsume,
  // Sign-in (only when AUTH_BACKEND=mongodb; each handler checks).
  'POST auth/signup': handleSignUp,
  'POST auth/signin': handleSignIn,
  'POST auth/refresh': handleRefresh,
  'POST auth/signout': handleSignOut,
  'GET auth/confirm': handleConfirm,
  'POST auth/recover': handleRecover,
  'POST auth/reset': handleReset,
  'POST auth/password': handleChangePassword,
  'POST auth/admin-password': handleAdminSetPassword,
}

export function routeOf(url: URL) {
  const fromQuery = url.searchParams.get('path')
  const raw = fromQuery ?? url.pathname.replace(/^\/api\/data\/?/, '')
  return raw.replace(/^\/+|\/+$/g, '')
}

export async function handleDataRequest(request: Request) {
  const route = routeOf(new URL(request.url))
  if (route === 'health') {
    try {
      return await handleDatabaseHealth(request)
    } catch (error) {
      console.error('[data] health check error', error instanceof Error ? redactSecrets(error.message) : error)
      return json(503, { status: 'unavailable' })
    }
  }

  const handler = routes[`${request.method} ${route}`]
  if (!handler) {
    const known = Object.keys(routes).some((key) => key.endsWith(` ${route}`))
    return json(known ? 405 : 404, { error: known ? 'Method not allowed.' : 'Not found.' })
  }
  // While Supabase is still the live database, nothing may be written to MongoDB through the app.
  if (!isMongoBackend()) return json(503, { error: 'The MongoDB data API is not enabled on this deployment.' })

  try {
    return await handler(request)
  } catch (error) {
    if (error instanceof HttpError || error instanceof AuthError) return json(error.status, { error: error.message })
    if (error instanceof DatabaseConfigError) {
      console.error('[data] configuration error:', error.message)
      return json(503, { error: 'The database is not configured.' })
    }
    if (error instanceof DatabaseUnavailableError) return json(503, { error: error.message })
    if (error instanceof MailConfigError || error instanceof TokenConfigError) {
      console.error('[data] sign-in configuration error:', error.message)
      return json(503, { error: 'Sign-in is not fully set up on this server. Please contact support.' })
    }
    console.error('[data] unhandled error on', route, error instanceof Error ? redactSecrets(error.stack ?? error.message) : error)
    return json(500, { error: 'Something went wrong. Please try again.' })
  }
}
