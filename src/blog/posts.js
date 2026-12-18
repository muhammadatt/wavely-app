/**
 * The blog (`/blog/` and `/blog/<slug>/`) — posts are Markdown files in
 * `src/content/blog/`, one per post, named `<slug>.md`. Start a new post by
 * copying `_template.md` (files starting with `_` are never published).
 *
 * Everything here is pure and runs in both places that render a post: the
 * browser (`src/blog/main.js`, so `vite dev` reloads on save) and the build
 * (`vite.config.js` pre-renders every post into its own HTML, for crawlers,
 * link previews and readers with scripts off). Both call the same functions,
 * so the two can never disagree.
 *
 * A post starts with a front matter block:
 *
 *   ---
 *   title: The post's H1 and <title>
 *   description: One or two sentences — the lead under the title, the meta
 *                description and the link-preview text (≤ 160 characters)
 *   date: 2026-12-07          publication date, YYYY-MM-DD
 *   updated: 2026-12-20       optional: last meaningful revision
 *   author: crisp.fm team     optional, default 'crisp.fm team'
 *   category: Comparisons     optional: the breadcrumb, and the eyebrow on index cards
 *   draft: true               optional: shown in dev builds only
 *   ---
 *
 * The body is the legal pages' Markdown (`src/legal/markdown.js`) plus tables.
 * Do NOT start it with a `#` heading — the title comes from the front matter.
 * Every `##` heading goes into the post's table of contents. A section headed
 * `## Frequently asked questions` (or `## FAQ`) whose questions are `###`
 * headings also becomes FAQPage structured data.
 */
import { renderMarkdown } from '../legal/markdown.js'

export const BLOG_URL = '/blog/'
export const DEFAULT_AUTHOR = 'crisp.fm team'

const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** `src/content/blog/<slug>.md` → `<slug>`, or null for a non-post (`_template.md`, other files). */
export function postSlugFromFile(path) {
  const m = /(?:^|\/)([a-z0-9][a-z0-9-]*)\.md$/.exec(path)
  return m ? m[1] : null
}

/** Split `---` front matter off a Markdown source: `{ meta, body }`. */
export function parseFrontmatter(source) {
  const text = String(source).replace(/\r\n?/g, '\n')
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (!m) return { meta: {}, body: text }
  const meta = {}
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (!kv) continue
    let v = kv[2].trim()
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1)
    meta[kv[1]] = v === 'true' ? true : v === 'false' ? false : v
  }
  return { meta, body: text.slice(m[0].length) }
}

/** Words → minutes at 220 wpm, never under 1. */
export function readingMinutes(markdown) {
  const words = String(markdown).replace(/<!--[\s\S]*?-->/g, '').split(/\s+/).filter(w => /[A-Za-z0-9]/.test(w)).length
  return Math.max(1, Math.round(words / 220))
}

/** `2026-12-07` → `December 7, 2026` (UTC, so the build and every browser agree). */
export function formatDate(iso) {
  const d = new Date(`${iso}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return String(iso ?? '')
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
}

const plain = s => String(s).replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').trim()

/**
 * The FAQ section's question / answer pairs, as plain text, from the Markdown:
 * every `###` under a `## FAQ` / `## Frequently asked questions` heading, with
 * the paragraphs up to the next heading as its answer.
 */
export function extractFaq(body) {
  const out = []
  let inFaq = false
  let cur = null
  for (const line of String(body).replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
    const h = /^(#{2,3})\s+(.*)$/.exec(line.trim())
    if (h && h[1] === '##') {
      if (cur) out.push(cur)
      cur = null
      inFaq = /^(faq|frequently asked questions)$/i.test(plain(h[2]))
      continue
    }
    if (!inFaq) continue
    if (h) {
      if (cur) out.push(cur)
      cur = { q: plain(h[2]), a: '' }
    } else if (cur && line.trim()) cur.a = `${cur.a} ${plain(line.trim().replace(/^([-*]|\d+[.)]|>)\s+/, ''))}`.trim()
  }
  if (cur) out.push(cur)
  return out.filter(f => f.q && f.a)
}

/**
 * One post from its file's source. Throws on a missing title, description or
 * date — a post without them would publish a page with no <title> or no lead.
 */
export function makePost(slug, source) {
  const { meta, body } = parseFrontmatter(source)
  for (const key of ['title', 'description', 'date']) {
    if (!meta[key]) throw new Error(`Blog post "${slug}" has no ${key} in its front matter`)
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(meta.date)) throw new Error(`Blog post "${slug}": date must be YYYY-MM-DD`)
  const { html } = renderMarkdown(body)
  const toc = [...html.matchAll(/<h2 id="([^"]+)">([\s\S]*?)<\/h2>/g)].map(m => ({ id: m[1], html: m[2].replace(/<a [^>]*>|<\/a>/g, '') }))
  return {
    slug,
    title: String(meta.title),
    description: String(meta.description),
    date: meta.date,
    updated: meta.updated && meta.updated !== meta.date ? meta.updated : null,
    author: meta.author || DEFAULT_AUTHOR,
    category: meta.category || null,
    draft: meta.draft === true,
    minutes: readingMinutes(body),
    html,
    toc,
    faq: extractFaq(body),
  }
}

/** The posts a build shows, newest first. Drafts only in dev builds. */
export function publishedPosts(posts, devBuild) {
  return posts
    .filter(p => devBuild || !p.draft)
    .sort((a, b) => (a.date === b.date ? a.slug.localeCompare(b.slug) : a.date < b.date ? 1 : -1))
}

export const blogUrl = slug => (slug ? `${BLOG_URL}${slug}/` : BLOG_URL)

/** `/blog/` → '' (the index), `/blog/<slug>/` → slug, anything else → null. */
export function blogSlugFromPath(pathname) {
  const m = /^\/blog(?:\/([^/]*))?(?:\/(?:index\.html)?)?$/.exec(pathname || '')
  if (!m) return null
  let slug = m[1] || ''
  if (slug === 'index.html') slug = ''
  try { slug = decodeURIComponent(slug) } catch { /* keep the raw segment */ }
  return slug
}

export const postPageTitle = post => `${post.title} | crisp.fm`

/* ---------- HTML: the post template and the index ---------- */

const initial = name => esc((String(name || '').trim()[0] || '?').toUpperCase())

const CLOCK_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.75V8l2.25 1.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'

/** A post's byline: avatar, author and dates on the left, reading time as a pill on the right. */
const byline = post => {
  const dates = [
    `<time datetime="${esc(post.date)}">${esc(formatDate(post.date))}</time>`,
    ...(post.updated ? [`<span>Updated <time datetime="${esc(post.updated)}">${esc(formatDate(post.updated))}</time></span>`] : []),
  ].join('<span class="bl-dot" aria-hidden="true">·</span>')
  return `<span class="bl-avatar" aria-hidden="true">${initial(post.author)}</span>`
    + `<span class="bl-byline-who"><span class="bl-author">${esc(post.author)}</span><span class="bl-dates">${dates}</span></span>`
    + `<span class="bl-readtime">${CLOCK_ICON}${post.minutes} min read</span>`
}

const card = post => `<li class="bl-card"><a href="${blogUrl(post.slug)}">`
  + (post.category ? `<span class="bl-eyebrow">${esc(post.category)}</span>` : '')
  + `<span class="bl-card-title">${esc(post.title)}</span>`
  + `<span class="bl-card-text">${esc(post.description)}</span>`
  + `<span class="bl-meta"><time datetime="${esc(post.date)}">${esc(formatDate(post.date))}</time><span class="bl-dot" aria-hidden="true">·</span>${post.minutes} min read</span>`
  + `</a></li>`

/** The closing call to action every post ends with. */
export const POST_CTA = {
  title: 'Try it on your own audio',
  text: 'Open a file in your browser, pick an effect, hear the before and after, and save. No download, and no account needed to apply an effect.',
  primary: { label: 'Open the editor', href: '/' },
  secondary: { label: 'Browse the effects', href: '/effects/' },
  note: 'Free to try · Runs in your browser',
}

/** A whole post page's `<main>` contents: header, contents, body, CTA, more posts. */
export function renderPostPage(post, others = []) {
  const toc = post.toc.length >= 3
    ? `<nav class="bl-toc" aria-label="Contents"><p class="bl-toc-title">In this post</p><ul>${post.toc.map(t => `<li><a href="#${t.id}">${t.html}</a></li>`).join('')}</ul></nav>`
    : ''
  const more = others.filter(p => p.slug !== post.slug).slice(0, 3)
  return [
    `<article class="bl-post">`,
    `<nav class="bl-crumbs" aria-label="Breadcrumb"><a href="${BLOG_URL}">Blog</a>${post.category ? `<span aria-hidden="true">/</span><span>${esc(post.category)}</span>` : ''}</nav>`,
    `<header class="bl-head">`,
    `<h1>${esc(post.title)}</h1>`,
    `<p class="bl-lead">${esc(post.description)}</p>`,
    `<div class="bl-byline">${byline(post)}</div>`,
    `</header>`,
    toc,
    `<div class="bl-body">${post.html}</div>`,
    `<aside class="bl-cta"><div class="bl-cta-text"><h2>${esc(POST_CTA.title)}</h2><p>${esc(POST_CTA.text)}</p><p class="bl-cta-note">${esc(POST_CTA.note)}</p></div><p class="bl-cta-actions">`
      + `<a class="bl-btn" href="${POST_CTA.primary.href}">${esc(POST_CTA.primary.label)}</a>`
      + `<a class="bl-btn bl-btn--ghost" href="${POST_CTA.secondary.href}">${esc(POST_CTA.secondary.label)}</a></p></aside>`,
    `</article>`,
    more.length ? `<section class="bl-more"><h2>More from the blog</h2><ul class="bl-cards">${more.map(card).join('')}</ul></section>` : '',
  ].join('')
}

/** The index page's `<main>` contents. */
export function renderIndexPage(posts) {
  return `<header class="bl-head bl-head--index"><h1>Blog</h1><p class="bl-lead">Guides, comparisons and practical advice for making voice recordings sound better.</p></header>`
    + (posts.length ? `<ul class="bl-cards">${posts.map(card).join('')}</ul>` : '<p>No posts yet.</p>')
}

/** schema.org data for a post: a BlogPosting, plus a FAQPage when it has a FAQ. */
export function postLd(post, origin = '') {
  const url = origin ? origin + blogUrl(post.slug) : undefined
  const ld = [{
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: post.title,
    description: post.description,
    datePublished: post.date,
    dateModified: post.updated || post.date,
    author: { '@type': 'Organization', name: post.author },
    publisher: { '@type': 'Organization', name: 'crisp.fm' },
    ...(url ? { url, mainEntityOfPage: url } : {}),
  }]
  if (post.faq.length) {
    ld.push({
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: post.faq.map(f => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
    })
  }
  return ld
}
