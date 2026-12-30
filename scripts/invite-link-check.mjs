/**
 * Where an auth email's link lands, in a real browser against a mocked
 * Supabase. Supabase sends a return address missing from its Redirect URLs
 * list to the editor (`/`), so every link here is opened there:
 *   1. an invite sign-up's link goes on to the invite page, its code unspent;
 *   2. an expired link first says so there, and the next link still works;
 *   3. a link asked for in the EDITOR stays there, whatever invite was left;
 *   4. a link opened in a browser that never asked says so, in the login form;
 *   5. the sign-in popup is never forwarded.
 *
 *   npm run invite:check
 *
 * Starts its own `vite` on PORT, with accounts switched on.
 */
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

const PORT = Number(process.env.PORT ?? 5247)
const ORIGIN = `http://localhost:${PORT}`
const SUPABASE = 'https://demo.supabase.co'

const server = spawn(process.execPath, ['node_modules/.bin/vite', '--port', String(PORT), '--strictPort'], {
  stdio: 'ignore', env: { ...process.env, VITE_SUPABASE_URL: SUPABASE, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_x', VITE_AUTH_PROVIDERS: 'google' },
})
let exited = false
server.on('exit', () => { exited = true })
for (const until = Date.now() + 40000; ;) {
  if (exited || Date.now() > until) { server.kill(); console.error(`dev server did not start on ${PORT}`); process.exit(1) }
  try { if ((await fetch(ORIGIN)).ok) break } catch { /* not yet */ }
  await new Promise(r => setTimeout(r, 300))
}

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url')
const exp = Math.floor(Date.now() / 1000) + 36000
const user = { id: 'u1', aud: 'authenticated', email: 'a@b.co', user_metadata: {}, app_metadata: { provider: 'email' }, created_at: new Date().toISOString() }
const session = { access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'u1', exp })}.x`, refresh_token: 'r', token_type: 'bearer', expires_in: 36000, expires_at: exp, user }
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }
const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) })

const browser = await chromium.launch(existsSync('/opt/pw-browsers/chromium') ? { executablePath: '/opt/pw-browsers/chromium' } : {})
let failed = 0
const check = (ok, what) => { console.log(`${ok ? 'ok   ' : 'FAIL '} ${what}`); if (!ok) failed++ }

/** One browser profile, as one visitor has. */
async function visitor(fn) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const v = { context, exchanges: 0 }
  await context.route(`${SUPABASE}/**`, (route) => {
    const { pathname } = new URL(route.request().url())
    if (route.request().method() === 'OPTIONS') return json(route, {})
    if (pathname.endsWith('/token')) { v.exchanges++; return json(route, session) }
    return json(route, /\/(user|signup)$/.test(pathname) ? user : {})
  })
  await context.route('**/api/**', route => (new URL(route.request().url()).pathname.startsWith('/api/') ? json(route, { id: 'u1', plan: 'free' }) : route.continue()))
  v.open = async (path) => {
    const page = await context.newPage()
    page.on('pageerror', (e) => check(false, `page error: ${e.message}`))
    await page.goto(ORIGIN + path)
    return page
  }
  v.signUpOnInvite = async () => {
    const page = await v.open('/hi/@mika')
    await page.fill('input[type=email]', 'a@b.co')
    await page.click('button:has-text("Continue"):not(:has-text("with"))')
    await page.fill('input[type=password]', 'Correct-horse-9')
    await page.click('.su-form button[type=submit]')
    await page.waitForSelector('text=Check your inbox')
  }
  try { await fn(v) } catch (e) { check(false, e.message) } finally { await context.close() }
}
const path = page => new URL(page.url()).pathname
const shows = (page, text) => page.waitForSelector(text, { timeout: 15000 }).then(() => true, () => false)

const DEAD = '/?error=access_denied&error_code=otp_expired'
const DIALOG = '[role=dialog] .auth-error'

await Promise.all([
  visitor(async (v) => {
    await v.signUpOnInvite()
    const page = await v.open('/?code=abc')
    check(await shows(page, '.fn-skip') && path(page) === '/hi/@mika', 'an invite link that lands on the editor opens onboarding')
    check(v.exchanges === 1, `its code is exchanged once (${v.exchanges})`)
    check(await page.evaluate(() => localStorage.getItem('wavely:pending-invite')) === null, 'the invite is forgotten once signed in')
  }),
  visitor(async (v) => {
    await v.signUpOnInvite()
    const dead = await v.open(DEAD)
    check(await shows(dead, '.su-error:has-text("expired")') && path(dead) === '/hi/@mika', 'an expired invite link says so on the invite page')
    check(!/error/.test(dead.url()), 'and leaves a clean address')
    const page = await v.open('/?code=abc')
    check(await shows(page, '.fn-skip') && path(page) === '/hi/@mika', 'the next link still opens onboarding')
  }),
  visitor(async (v) => {
    await v.signUpOnInvite()
    // An expired link stands in for "open the login form in the editor".
    const editor = await v.context.newPage()
    await editor.addInitScript(() => localStorage.removeItem('wavely:pending-invite'))
    await editor.goto(ORIGIN + DEAD)
    check(await shows(editor, `${DIALOG}:has-text("expired")`), 'an expired link in the editor opens the login form and says so')
    await editor.evaluate(() => localStorage.setItem('wavely:pending-invite', JSON.stringify({ path: '/hi/@mika', at: Date.now() })))
    await editor.click('[role=dialog] button:has-text("link"):not([disabled])')
    await editor.fill('[role=dialog] input[type=email]', 'a@b.co')
    await editor.click('[role=dialog] button:has-text("Send link")')
    await shows(editor, '[role=dialog] >> text=a@b.co')
    const page = await v.open('/?code=abc')
    await page.waitForFunction(() => !location.search, null, { timeout: 15000 })
    check(path(page) === '/' && v.exchanges === 1, 'a link asked for in the editor logs in there, not on an old invite')
  }),
  visitor(async (v) => {
    const page = await v.open('/hi/@mika?code=abc')
    check(await shows(page, '.su-error:has-text("different browser")'), 'an invite link opened in another browser says so')
    const editor = await v.open('/?code=abc')
    check(await shows(editor, `${DIALOG}:has-text("different browser")`), 'and so does the editor')
  }),
  visitor(async (v) => {
    await v.signUpOnInvite()
    const page = await v.context.newPage()
    await page.addInitScript(() => { window.name = 'wavely-auth'; window.close = () => { window.__closed = true } })
    await page.goto(`${ORIGIN}/?code=abc`)
    await page.waitForFunction(() => window.__closed, null, { timeout: 15000 })
    check(path(page) === '/', 'the sign-in popup finishes where it landed')
  }),
])

await browser.close()
server.kill()
console.log(failed ? `\n${failed} failed` : '\nall email links land where they should')
process.exit(failed ? 1 : 0)
