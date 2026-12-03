import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

const AUTH_TIMEOUT_MS = 5_000

export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({
    request,
  })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({
            request,
          })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  // IMPORTANT: Avoid writing any logic between createServerClient and
  // supabase.auth.getClaims(). A simple mistake could make it very hard to debug
  // issues with users being logged out unexpectedly.
  // getClaims() refreshes an expired session like getUser() did, but verifies the
  // JWT locally when the project uses asymmetric signing keys instead of asking the
  // Auth server on every request, page and API call alike. With a symmetric key it
  // falls back to the Auth server, so it is never slower than before.
  // When Supabase can't be reached, auth-js retries a session refresh with backoff for
  // up to ~30s, longer than Vercel's 25s middleware limit, so every signed-in request
  // ends in a 504 MIDDLEWARE_INVOCATION_TIMEOUT. Give up after AUTH_TIMEOUT_MS and
  // answer 503 instead, so an outage shows up as one quickly.
  const result = await Promise.race([
    supabase.auth.getClaims(),
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), AUTH_TIMEOUT_MS)),
  ])

  const pathname = request.nextUrl.pathname

  if (result === 'timeout') {
    const message = 'Supabase Auth did not respond in time. Try again shortly.'
    return pathname.startsWith('/api/')
      ? NextResponse.json({ error: message }, { status: 503, headers: { 'Retry-After': '30' } })
      : new NextResponse(message, {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '30' },
        })
  }

  const user = result.data?.claims ?? null

  // Redirect unauthenticated users away from protected routes
  if (!user && pathname !== '/login') {
    if (pathname.startsWith('/api/')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const url = request.nextUrl.clone()
    url.pathname = '/login'
    return NextResponse.redirect(url)
  }

  // Redirect authenticated users trying to access login page back to home
  if (user && pathname === '/login') {
    const url = request.nextUrl.clone()
    url.pathname = '/'
    return NextResponse.redirect(url)
  }

  return supabaseResponse
}
