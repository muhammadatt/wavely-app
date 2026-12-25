import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'

/**
 * Developer-only modules, stubbed out of production builds.
 *
 * `DEV_TUNING_PANELS` already makes these unreachable at runtime, but an
 * unreachable dynamic import still gets a chunk emitted — an orphan file that
 * nothing references yet anyone can fetch. Resolving the module to an empty
 * stub when the flag is off means there is no chunk at all, which is what the
 * flag's docstring claims.
 *
 * Keep this list in sync with the guards in src/devFlags.js.
 *
 * The enable check MUST read the same env Vite injects into the client. It used
 * to read process.env directly, which only sees the OS environment — so setting
 * VITE_DEV_PANELS=1 in .env.local (what devFlags.js tells you to do) turned the
 * flag on in the app while this plugin still stripped the module. The async
 * import then resolved to the stub and the panel rendered nothing at all, with
 * no error to explain it. loadEnv reads the .env files exactly as Vite does.
 */
const DEV_ONLY_MODULES = [/SibilanceTuningPanel\.vue$/, /ModulaGalleryWindow\.vue$/]

function stripDevOnlyModules(enabled) {
  const STUB = '\0dev-only-stub'
  return {
    name: 'wavely:strip-dev-only',
    apply: 'build',
    // Must beat @vitejs/plugin-vue to the .vue specifier.
    enforce: 'pre',
    resolveId(source) {
      if (enabled) return null
      if (DEV_ONLY_MODULES.some(re => re.test(source))) return STUB
      return source === STUB ? STUB : null
    },
    load(id) {
      // A component import that resolves to nothing would throw; render nothing.
      return id === STUB ? 'export default { render: () => null }' : null
    },
  }
}

/**
 * The standalone help pages (`help/index.html`, `src/help/`).
 *
 * One HTML entry serves every page; which effect it shows is read from the
 * path. So that `/help/<id>/` works on any static host with no rewrite rule,
 * the build writes a copy of the entry at `help/<id>/index.html` for every
 * published page (the asset URLs in it are absolute, so a copy one level down
 * loads the same bundle), with the effect's name in its <title>. The dev and
 * preview servers rewrite the same paths to the entry.
 */
function helpPages(devPanels) {
  let outDir = 'dist'
  const rewrite = (req, _res, next) => {
    const path = (req.url || '').split('?')[0]
    if (/^\/help(\/[^/.]*)?\/?$/.test(path)) req.url = '/help/index.html'
    next()
  }
  return {
    name: 'wavely:help-pages',
    configResolved(config) {
      outDir = config.build.outDir
    },
    // `public/` is copied wholesale, so the screenshots of effects a production
    // build hides would still be fetchable. Remove them, like their pages.
    async closeBundle() {
      if (devPanels) return
      const { rm } = await import('node:fs/promises')
      const { join, resolve } = await import('node:path')
      const { HELP_META, helpSlug } = await import('./src/content/help/index.js')
      for (const [id, meta] of Object.entries(HELP_META)) {
        if (meta.release === 'dev') await rm(join(resolve(outDir), 'help/shots', helpSlug(id)), { recursive: true, force: true })
      }
    },
    configureServer(server) {
      server.middlewares.use(rewrite)
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewrite)
    },
    // `post`: Vite's own HTML plugin emits the entry in this same hook.
    // The help index is imported HERE, at build time, not at the top of this
    // file: anything the config imports is a config dependency, and Vite
    // restarts the dev server whenever one changes — every edit to a help page.
    generateBundle: { order: 'post', async handler(_options, bundle) {
      const entry = bundle['help/index.html']
      if (!entry) return
      const { HELP_META, publishedHelpIds, helpSlugsFor } = await import('./src/content/help/index.js')
      const html = String(entry.source)
      for (const id of publishedHelpIds(devPanels)) {
        const title = HELP_META[id].title.replace(/&/g, '&amp;').replace(/</g, '&lt;')
        // A page's old slugs get a copy too, so links from before a rename work.
        for (const slug of helpSlugsFor(id)) {
          this.emitFile({
            type: 'asset',
            fileName: `help/${slug}/index.html`,
            source: html.replace(/<title>[^<]*<\/title>/, `<title>${title} help — crisp.fm</title>`),
          })
        }
      }
    } },
  }
}

/**
 * The effect marketing pages (`effects/index.html`, `src/marketing/`), at
 * `/effects/` and `/effects/<slug>/` — the help pages' arrangement: one entry,
 * a copy per published page at `effects/<slug>/index.html`, and the same
 * rewrite in dev and preview.
 *
 * Unlike the help pages these are for search engines and link previews, so
 * each copy also gets its own <title>, meta description, Open Graph / Twitter
 * card and a schema.org SoftwareApplication. With `SITE_URL` set (the public
 * origin, e.g. https://crisp.fm) the canonical link and the card image are
 * absolute, as crawlers want them; without it they are left out / relative.
 */
function marketingPages(devPanels, siteUrl) {
  let outDir = 'dist'
  const rewrite = (req, _res, next) => {
    const path = (req.url || '').split('?')[0]
    if (/^\/effects(\/[^/.]*)?\/?$/.test(path)) req.url = '/effects/index.html'
    next()
  }
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
  return {
    name: 'wavely:marketing-pages',
    configResolved(config) {
      outDir = config.build.outDir
    },
    // `public/` is copied wholesale, so the rendered takes of an effect this
    // build hides would still be fetchable under /effects/<slug>/. Remove them, like their pages.
    async closeBundle() {
      if (devPanels) return
      const { rm } = await import('node:fs/promises')
      const { join, resolve } = await import('node:path')
      const { MARKETING, publishedMarketingIds, marketingSlug } = await import('./src/content/marketing/index.js')
      const published = new Set(publishedMarketingIds(false))
      for (const id of Object.keys(MARKETING)) {
        if (!published.has(id)) await rm(join(resolve(outDir), 'effects', marketingSlug(id)), { recursive: true, force: true })
      }
    },
    configureServer(server) {
      server.middlewares.use(rewrite)
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewrite)
    },
    generateBundle: { order: 'post', async handler(_options, bundle) {
      const entry = bundle['effects/index.html']
      if (!entry) return
      const { readFile } = await import('node:fs/promises')
      const {
        MARKETING, publishedMarketingIds, marketingSlugsFor, marketingUrl, marketingTitle, marketingPageTitle,
      } = await import('./src/content/marketing/index.js')
      const { requiredPlan } = await import('./src/auth/plans.js')
      const html = String(entry.source)
      const origin = siteUrl ? siteUrl.replace(/\/$/, '') : ''
      for (const id of publishedMarketingIds(devPanels)) {
        const page = MARKETING[id]
        const url = marketingUrl(id)
        let image = null
        try {
          const shots = JSON.parse(await readFile(new URL(`./src/content/help/shots/${id}.json`, import.meta.url), 'utf8'))
          image = shots.face?.src ?? shots.panel?.src ?? null
        } catch { /* no screenshot yet */ }
        const title = marketingPageTitle(id)
        const ld = {
          '@context': 'https://schema.org',
          '@type': 'SoftwareApplication',
          name: marketingTitle(id),
          applicationCategory: 'MultimediaApplication',
          applicationSubCategory: page.eyebrow,
          operatingSystem: 'Web browser',
          description: page.description,
          ...(origin ? { url: origin + url } : {}),
          ...(image ? { screenshot: origin + image } : {}),
          ...(!page.feature || requiredPlan(page.feature) === 'free'
            ? { offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' } } : {}),
        }
        const head = [
          `<meta property="og:type" content="website" />`,
          `<meta property="og:site_name" content="crisp.fm" />`,
          `<meta property="og:title" content="${esc(title)}" />`,
          `<meta property="og:description" content="${esc(page.description)}" />`,
          ...(origin ? [`<link rel="canonical" href="${esc(origin + url)}" />`, `<meta property="og:url" content="${esc(origin + url)}" />`] : []),
          ...(image && origin ? [`<meta property="og:image" content="${esc(origin + image)}" />`] : []),
          `<meta name="twitter:card" content="${image && origin ? 'summary_large_image' : 'summary'}" />`,
          `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`,
        ].join('\n    ')
        // An old slug (a rename) gets a copy too, canonical on the new URL.
        for (const slug of marketingSlugsFor(id)) this.emitFile({
          type: 'asset',
          fileName: `effects/${slug}/index.html`,
          source: html
            .replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`)
            .replace(/<meta name="description" content="[^"]*" \/>/, `<meta name="description" content="${esc(page.description)}" />`)
            .replace('<!-- marketing-head -->', head),
        })
      }
    } },
  }
}

/**
 * The task landing pages (`tools/index.html`, `src/tools/`), at `/tools/` and
 * `/tools/<slug>/` — the effect pages' arrangement: one entry, a copy per
 * published page at `tools/<slug>/index.html`, the same rewrite in dev and
 * preview. These pages exist for search, so each copy also gets its <title>,
 * description, Open Graph, a FAQPage JSON-LD and the page's TEXT pre-rendered
 * inside the mount point (heading, steps, questions, related tools) — readable with
 * scripts off; the app replaces it on mount.
 */
function toolPages(devPanels, siteUrl) {
  const rewrite = (req, _res, next) => {
    const path = (req.url || '').split('?')[0]
    if (/^\/tools(\/[^/.]*)?\/?$/.test(path)) req.url = '/tools/index.html'
    next()
  }
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
  return {
    name: 'wavely:tool-pages',
    configureServer(server) {
      server.middlewares.use(rewrite)
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewrite)
    },
    generateBundle: { order: 'post', async handler(_options, bundle) {
      const entry = bundle['tools/index.html']
      if (!entry) return
      const { TOOLS, groupedTools, publishedToolSlugs, relatedTools, toolUrl, toolPageTitle, toolFaqLd } = await import('./src/content/tools/index.js')
      const html = String(entry.source)
      const origin = siteUrl ? siteUrl.replace(/\/$/, '') : ''
      const slugs = publishedToolSlugs(devPanels)
      for (const slug of slugs) {
        const t = TOOLS[slug]
        const url = toolUrl(slug)
        const title = toolPageTitle(slug)
        let image = null
        try {
          const { readFile } = await import('node:fs/promises')
          image = JSON.parse(await readFile(new URL(`./src/content/help/shots/${t.effect}.json`, import.meta.url), 'utf8')).face?.src ?? null
        } catch { /* no screenshot yet */ }
        const head = [
          `<meta property="og:type" content="website" />`,
          `<meta property="og:site_name" content="crisp.fm" />`,
          `<meta property="og:title" content="${esc(title)}" />`,
          `<meta property="og:description" content="${esc(t.description)}" />`,
          ...(origin ? [`<link rel="canonical" href="${esc(origin + url)}" />`, `<meta property="og:url" content="${esc(origin + url)}" />`] : []),
          ...(image && origin ? [`<meta property="og:image" content="${esc(origin + image)}" />`] : []),
          `<meta name="twitter:card" content="${image && origin ? 'summary_large_image' : 'summary'}" />`,
          `<script type="application/ld+json">${JSON.stringify(toolFaqLd(slug)).replace(/</g, '\\u003c')}</script>`,
        ].join('\n    ')
        const body = [
          `<h1>${esc(t.h1)}</h1>`, `<p>${esc(t.subhead)}</p>`,
          `<h2>${esc(t.howTo)}</h2><ol>${t.steps.map(s => `<li><strong>${esc(s.title)}</strong> ${esc(s.text)}</li>`).join('')}</ol>`,
          `<h2>Questions</h2>${t.faq.map(f => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`).join('')}`,
          `<h2>More ways to enhance your audio</h2><ul>${relatedTools(slug, slugs).map(r => `<li><a href="${toolUrl(r)}">${esc(TOOLS[r].name)}</a> ${esc(TOOLS[r].blurb)}</li>`).join('')}</ul>`,
        ].join('')
        this.emitFile({
          type: 'asset',
          fileName: `tools/${slug}/index.html`,
          source: html
            .replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`)
            .replace(/<meta name="description" content="[^"]*" \/>/, `<meta name="description" content="${esc(t.description)}" />`)
            .replace('<!-- tool-head -->', () => head)
            .replace('<!-- tool-body -->', () => body),
        })
      }
      // The index links every page, so crawlers find them from /tools/.
      entry.source = html.replace('<!-- tool-body -->', () => `<h1>Enhance your audio</h1>${groupedTools(slugs).map(g => `<h2>${esc(g.title)}</h2><ul>${g.slugs.map(s => `<li><a href="${toolUrl(s)}">${esc(TOOLS[s].h1)}</a></li>`).join('')}</ul>`).join('')}`)
    } },
  }
}

/**
 * The blog (`blog/index.html`, `src/blog/`), at `/blog/` and `/blog/<slug>/`.
 * Posts are Markdown in `src/content/blog/` (`_template.md` is the one to
 * copy). The tool pages' arrangement: one entry, a copy per published post at
 * `blog/<slug>/index.html` with its <title>, description, Open Graph,
 * BlogPosting (+ FAQPage) JSON-LD and the whole post pre-rendered — readable
 * with scripts off — and the index's post list written into the entry itself.
 * Drafts (`draft: true`) are built in dev builds only.
 */
function blogPages(devPanels, siteUrl) {
  const rewrite = (req, _res, next) => {
    const path = (req.url || '').split('?')[0]
    if (/^\/blog(\/[^/.]*)?\/?$/.test(path)) req.url = '/blog/index.html'
    next()
  }
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
  return {
    name: 'wavely:blog-pages',
    configureServer(server) {
      server.middlewares.use(rewrite)
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewrite)
    },
    generateBundle: { order: 'post', async handler(_options, bundle) {
      const entry = bundle['blog/index.html']
      if (!entry) return
      const { readdir, readFile } = await import('node:fs/promises')
      const {
        makePost, postSlugFromFile, publishedPosts, renderPostPage, renderIndexPage, postPageTitle, postLd, blogUrl,
      } = await import('./src/blog/posts.js')
      const dir = new URL('./src/content/blog/', import.meta.url)
      const all = []
      for (const file of (await readdir(dir)).sort()) {
        const slug = postSlugFromFile(file)
        if (slug) all.push(makePost(slug, await readFile(new URL(file, dir), 'utf8')))
      }
      const posts = publishedPosts(all, devPanels)
      const html = String(entry.source)
      const origin = siteUrl ? siteUrl.replace(/\/$/, '') : ''
      for (const post of posts) {
        const url = blogUrl(post.slug)
        const title = postPageTitle(post)
        const head = [
          `<meta property="og:type" content="article" />`,
          `<meta property="og:site_name" content="crisp.fm" />`,
          `<meta property="og:title" content="${esc(title)}" />`,
          `<meta property="og:description" content="${esc(post.description)}" />`,
          `<meta property="article:published_time" content="${esc(post.date)}" />`,
          ...(post.updated ? [`<meta property="article:modified_time" content="${esc(post.updated)}" />`] : []),
          ...(origin ? [`<link rel="canonical" href="${esc(origin + url)}" />`, `<meta property="og:url" content="${esc(origin + url)}" />`] : []),
          `<meta name="twitter:card" content="summary" />`,
          `<script type="application/ld+json">${JSON.stringify(postLd(post, origin)).replace(/</g, '\\u003c')}</script>`,
        ].join('\n    ')
        this.emitFile({
          type: 'asset',
          fileName: `blog/${post.slug}/index.html`,
          source: html
            .replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`)
            .replace(/<meta name="description" content="[^"]*" \/>/, `<meta name="description" content="${esc(post.description)}" />`)
            .replace('<!-- blog-head -->', () => head)
            .replace('<!-- blog-body -->', () => renderPostPage(post, posts)),
        })
      }
      // The index links every post, so crawlers find them from /blog/.
      entry.source = html
        .replace('<!-- blog-head -->', () => (origin ? `<link rel="canonical" href="${esc(origin + blogUrl())}" />` : ''))
        .replace('<!-- blog-body -->', () => renderIndexPage(posts))
    } },
  }
}

/**
 * The legal pages (`legal/index.html`, `src/legal/`), at `/terms/` and
 * `/privacy/`. The documents are Markdown in `src/content/legal/`, so they can
 * be edited as text: the dev server reloads on save, and the build renders
 * each into its own copy of the entry (`terms/index.html`, …) with the text
 * already in the HTML — readable by crawlers and with scripts off.
 */
/**
 * The shared before / after page (`s/index.html`, `src/listen/`) at
 * `/s/<id>`. The ids are made by users, so there is no copy per page: dev and
 * preview rewrite here, and production through `vercel.json`'s rewrite.
 */
function listenPage() {
  const rewrite = (req, _res, next) => {
    const path = (req.url || '').split('?')[0]
    if (/^\/s(\/[A-Za-z0-9]*)?\/?$/.test(path)) req.url = '/s/index.html' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '')
    next()
  }
  return {
    name: 'wavely:listen-page',
    configureServer(server) { server.middlewares.use(rewrite) },
    configurePreviewServer(server) { server.middlewares.use(rewrite) },
  }
}

/**
 * The personal invite page (`hi/index.html`, `src/invite/`) at `/hi/@<handle>`
 * and `/hi/@<handle>/<gift>`. Handles are anyone's, so there is no copy per
 * page: dev and preview rewrite here, production through `vercel.json`. A
 * handle may hold a dot (`john.doe`), so only the entry file itself is let
 * through unrewritten.
 */
export function isInvitePath(path) {
  return /^\/hi(\/[^/]+){0,2}\/?$/.test(path) && path !== '/hi/index.html'
}

function invitePage() {
  const rewrite = (req, _res, next) => {
    const path = (req.url || '').split('?')[0]
    if (isInvitePath(path)) req.url = '/hi/index.html' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '')
    next()
  }
  return {
    name: 'wavely:invite-page',
    configureServer(server) { server.middlewares.use(rewrite) },
    configurePreviewServer(server) { server.middlewares.use(rewrite) },
  }
}

function legalPages() {
  const rewrite = (req, _res, next) => {
    const path = (req.url || '').split('?')[0]
    if (/^\/(terms|privacy)(\/(index\.html)?)?$/.test(path)) req.url = '/legal/index.html'
    next()
  }
  return {
    name: 'wavely:legal-pages',
    configureServer(server) {
      server.middlewares.use(rewrite)
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewrite)
    },
    generateBundle: { order: 'post', async handler(_options, bundle) {
      const entry = bundle['legal/index.html']
      if (!entry) return
      const { readFile } = await import('node:fs/promises')
      const { renderMarkdown } = await import('./src/legal/markdown.js')
      const { LEGAL_PAGES } = await import('./src/legal/pages.js')
      const html = String(entry.source)
      for (const [id, page] of Object.entries(LEGAL_PAGES)) {
        const md = await readFile(new URL(`./src/content/legal/${page.file}`, import.meta.url), 'utf8')
        const { html: body, title } = renderMarkdown(md)
        const name = (title || page.label).replace(/&/g, '&amp;').replace(/</g, '&lt;')
        this.emitFile({
          type: 'asset',
          fileName: `${id}/index.html`,
          source: html
            .replace(/<title>[^<]*<\/title>/, `<title>${name} — crisp.fm</title>`)
            .replace('<!-- legal-body -->', () => body),
        })
      }
    } },
  }
}

/**
 * Plausible analytics (src/platform/analytics.js): its script on EVERY page —
 * editor, help, effects, tools, blog, legal, and the per-page copies the plugins
 * above write from those entries — at BUILD time only, and only when
 * `VITE_PLAUSIBLE_SRC` is set. Set it in the production environment alone and
 * previews, staging and localhost send nothing.
 *
 *   VITE_PLAUSIBLE_SRC     the script URL from Plausible's install snippet:
 *                          https://plausible.io/js/pa-XXXXXXXX.js (current) or
 *                          https://plausible.io/js/script.js (older snippets)
 *   VITE_PLAUSIBLE_DOMAIN  only for the older snippet: its data-domain
 *
 * The inline stub queues goal calls made before the script has loaded.
 */
export function plausibleTag(src, domain) {
  // Raw values: Vite escapes attribute values itself when it writes the tag.
  return {
    name: 'wavely:plausible',
    apply: 'build',
    transformIndexHtml() {
      if (!src) return []
      if (!/^https:\/\/[^\s"'<>]+$/.test(src)) throw new Error(`VITE_PLAUSIBLE_SRC must be an https URL, got "${src}"`)
      if (domain) {
        return [
          { tag: 'script', attrs: { defer: true, 'data-domain': domain, src }, injectTo: 'head' },
          { tag: 'script', children: 'window.plausible=window.plausible||function(){(window.plausible.q=window.plausible.q||[]).push(arguments)}', injectTo: 'head' },
        ]
      }
      return [
        { tag: 'script', attrs: { async: true, src }, injectTo: 'head' },
        { tag: 'script', children: 'window.plausible=window.plausible||function(){(plausible.q=plausible.q||[]).push(arguments)},plausible.init=plausible.init||function(i){plausible.o=i||{}};plausible.init()', injectTo: 'head' },
      ]
    },
  }
}

export default defineConfig(({ mode }) => {
  // Read the env exactly as Vite will, including .env files. The '' prefix
  // loads every variable, not just VITE_-prefixed ones, so the value is seen
  // however it was provided.
  const env = loadEnv(mode, process.cwd(), '')
  const devPanels = mode === 'development' || env.VITE_DEV_PANELS === '1'

  return {
    plugins: [
      stripDevOnlyModules(devPanels),
      helpPages(devPanels),
      marketingPages(devPanels, env.SITE_URL),
      toolPages(devPanels, env.SITE_URL),
      blogPages(devPanels, env.SITE_URL),
      legalPages(),
      listenPage(),
      invitePage(),
      plausibleTag(env.VITE_PLAUSIBLE_SRC, env.VITE_PLAUSIBLE_DOMAIN),
      vue(),
      tailwindcss(),
    ],
    build: {
      rollupOptions: {
        input: {
          main: fileURLToPath(new URL('./index.html', import.meta.url)),
          help: fileURLToPath(new URL('./help/index.html', import.meta.url)),
          effects: fileURLToPath(new URL('./effects/index.html', import.meta.url)),
          tools: fileURLToPath(new URL('./tools/index.html', import.meta.url)),
          blog: fileURLToPath(new URL('./blog/index.html', import.meta.url)),
          legal: fileURLToPath(new URL('./legal/index.html', import.meta.url)),
          listen: fileURLToPath(new URL('./s/index.html', import.meta.url)),
          invite: fileURLToPath(new URL('./hi/index.html', import.meta.url)),
        },
      },
    },
    server: {
      port: 5174,
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:3001',
          changeOrigin: true,
        },
        '/checker': {
          target: 'http://127.0.0.1:3001',
          changeOrigin: true,
        },
      },
    },
  }
})
