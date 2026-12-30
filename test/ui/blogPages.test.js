import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'

import {
  makePost, parseFrontmatter, postSlugFromFile, publishedPosts, blogSlugFromPath, extractFaq,
  renderPostPage, renderIndexPage, postLd, readingMinutes, formatDate,
} from '../../src/blog/posts.js'
import { youtubeEmbedUrl } from '../../src/blog/video.js'
import { renderMarkdown, youtubeId } from '../../src/legal/markdown.js'
import { publishedMarketingIds, marketingSlug } from '../../src/content/marketing/index.js'
import { publishedToolSlugs } from '../../src/content/tools/index.js'
import { publishedHelpIds, helpSlug } from '../../src/content/help/meta.js'
import { LEGAL_PAGES } from '../../src/legal/pages.js'

const DIR = new URL('../../src/content/blog/', import.meta.url)
const files = readdirSync(DIR).filter(f => f.endsWith('.md'))
const read = f => readFileSync(new URL(f, DIR), 'utf8')
const posts = files.map(f => [f, postSlugFromFile(f)]).filter(([, s]) => s).map(([f, s]) => makePost(s, read(f)))

test('every post parses, with a description that fits a search result', () => {
  assert.ok(posts.length >= 1)
  for (const p of posts) {
    assert.match(p.slug, /^[a-z0-9][a-z0-9-]*$/)
    assert.ok(p.description.length <= 200, `${p.slug}: description is ${p.description.length} characters`)
    assert.ok(!/<h1/.test(p.html), `${p.slug}: no # heading in the body (the title is the front matter's)`)
    assert.ok(!p.html.includes('<!--'), `${p.slug}: editor comments are not shown`)
  }
})

test('the template is never published but parses as a post', () => {
  assert.equal(postSlugFromFile('_template.md'), null)
  const t = makePost('template', read('_template.md'))
  assert.equal(t.draft, true)
  assert.ok(t.toc.length >= 3)
  assert.ok(t.faq.length >= 2)
})

test('the first post is published, with contents, a table and an FAQ', () => {
  const p = publishedPosts(posts, false).find(x => x.slug === 'free-alternatives-to-audacity')
  assert.ok(p, 'published in production')
  assert.ok(p.toc.length >= 8)
  assert.match(p.html, /<table>/)
  assert.ok(p.faq.length >= 4)
  assert.ok(p.minutes >= 5)
})

test('every site link in a post points at a page that exists', () => {
  const ok = new Set(['/', '/effects/', '/tools/', '/help/', '/blog/'])
  for (const id of publishedMarketingIds(false)) ok.add(`/effects/${marketingSlug(id)}/`)
  for (const s of publishedToolSlugs(false)) ok.add(`/tools/${s}/`)
  for (const id of publishedHelpIds(false)) ok.add(`/help/${helpSlug(id)}/`)
  for (const id of Object.keys(LEGAL_PAGES)) ok.add(`/${id}/`)
  for (const p of publishedPosts(posts, false)) ok.add(`/blog/${p.slug}/`)
  for (const p of [...posts, makePost('template', read('_template.md'))]) {
    for (const [, href] of p.html.matchAll(/<a href="(\/[^"#]*)/g)) {
      assert.ok(ok.has(href), `${p.slug}: ${href} is not a published page`)
    }
  }
})

test('every image in a post is a site path to a file in public/', () => {
  for (const p of [...posts, makePost('template', read('_template.md'))]) {
    for (const [, src, alt] of p.html.matchAll(/<img src="([^"]*)" alt="([^"]*)"/g)) {
      assert.ok(src.startsWith('/'), `${p.slug}: ${src} is not a site path`)
      assert.ok(existsSync(new URL(`../../public${src}`, import.meta.url)), `${p.slug}: ${src} is not in public/`)
      assert.ok(alt.length >= 10, `${p.slug}: ${src} needs alt text`)
    }
  }
})

test('the markdown renders an image line as a figure, and refuses other schemes', () => {
  assert.equal(renderMarkdown('![A shot](/a.jpg "The caption")').html,
    '<figure><img src="/a.jpg" alt="A shot" loading="lazy" decoding="async" /><figcaption>The caption</figcaption></figure>')
  assert.equal(renderMarkdown('![x](javascript:void)').html, '')
})

test('a poster image linking to YouTube becomes a click-to-load video', () => {
  for (const url of ['https://youtu.be/E3wIKn81Ui4', 'https://youtu.be/E3wIKn81Ui4?si=x', 'https://www.youtube.com/watch?v=E3wIKn81Ui4',
    'https://www.youtube.com/watch?t=5&v=E3wIKn81Ui4', 'https://www.youtube.com/shorts/E3wIKn81Ui4']) assert.equal(youtubeId(url), 'E3wIKn81Ui4', url)
  for (const url of ['https://example.com/watch?v=E3wIKn81Ui4', 'https://youtu.be/short', 'javascript:alert(1)']) assert.equal(youtubeId(url), null, url)
  const { html } = renderMarkdown('[![The video](/v.jpg)](https://youtu.be/E3wIKn81Ui4 "Cap")')
  assert.match(html, /^<figure class="video"><a class="video-link" href="https:\/\/www\.youtube\.com\/watch\?v=E3wIKn81Ui4" data-youtube="E3wIKn81Ui4"><img src="\/v\.jpg" alt="The video"/)
  assert.match(html, /<figcaption>Cap<\/figcaption><\/figure>$/)
  assert.ok(!html.includes('<iframe'), 'nothing loads from YouTube before a click')
  assert.match(youtubeEmbedUrl('E3wIKn81Ui4'), /^https:\/\/www\.youtube-nocookie\.com\/embed\/E3wIKn81Ui4\?/)
})

test('the Audacity post shows its video between the intro and the first section', () => {
  const { html } = posts.find(p => p.slug === 'free-alternatives-to-audacity')
  assert.ok(html.indexOf('data-youtube="E3wIKn81Ui4"') > html.indexOf('<p>'))
  assert.ok(html.indexOf('data-youtube="E3wIKn81Ui4"') < html.indexOf('<h2'))
})

test('drafts are dev-only and posts sort newest first', () => {
  const a = { slug: 'a', date: '2026-01-01', draft: false }
  const b = { slug: 'b', date: '2026-03-01', draft: true }
  const c = { slug: 'c', date: '2026-02-01', draft: false }
  assert.deepEqual(publishedPosts([a, b, c], false).map(p => p.slug), ['c', 'a'])
  assert.deepEqual(publishedPosts([a, b, c], true).map(p => p.slug), ['b', 'c', 'a'])
})

test('front matter, required fields and helpers', () => {
  const { meta, body } = parseFrontmatter('---\ntitle: "A: B"\ndraft: true\ndate: 2026-12-07\n---\nHello')
  assert.deepEqual(meta, { title: 'A: B', draft: true, date: '2026-12-07' })
  assert.equal(body, 'Hello')
  assert.throws(() => makePost('x', '---\ntitle: T\ndate: 2026-01-01\n---\nbody'), /description/)
  assert.throws(() => makePost('x', '---\ntitle: T\ndescription: D\ndate: 7 Dec\n---\nbody'), /YYYY-MM-DD/)
  assert.equal(formatDate('2026-12-07'), 'December 7, 2026')
  assert.equal(readingMinutes('word '.repeat(660)), 3)
  assert.equal(readingMinutes(''), 1)
})

test('FAQ extraction takes ### questions under the FAQ heading only', () => {
  const faq = extractFaq('## Intro\n### Not a q\ntext\n## FAQ\n### Is it **free**?\nYes, [see](/x).\nMore.\n### Empty?\n## After\n### No\nx')
  assert.deepEqual(faq, [{ q: 'Is it free?', a: 'Yes, see. More.' }])
})

test('post page: header, contents, CTA, more posts and structured data', () => {
  const p = makePost('p', '---\ntitle: T & U\ndescription: D\ndate: 2026-12-07\ncategory: Guides\n---\n## One\nx\n## Two\ny\n## Three\nz\n## FAQ\n### Q?\nA.')
  const other = makePost('o', '---\ntitle: Other\ndescription: OD\ndate: 2026-01-01\n---\nx')
  const html = renderPostPage(p, [p, other])
  assert.match(html, /<h1>T &amp; U<\/h1>/)
  assert.match(html, /<nav class="bl-toc"[\s\S]*href="#one"/)
  assert.match(html, /class="bl-cta"/)
  assert.match(html, /More from the blog[\s\S]*href="\/blog\/o\/"/)
  assert.ok(!/href="\/blog\/p\/"/.test(html), 'a post does not list itself')
  const ld = postLd(p, 'https://crisp.fm')
  assert.equal(ld[0]['@type'], 'BlogPosting')
  assert.equal(ld[0].url, 'https://crisp.fm/blog/p/')
  assert.equal(ld[1]['@type'], 'FAQPage')
  assert.match(renderIndexPage([p, other]), /href="\/blog\/p\/"[\s\S]*href="\/blog\/o\/"/)
})

test('paths map to the index or a post', () => {
  assert.equal(blogSlugFromPath('/blog/'), '')
  assert.equal(blogSlugFromPath('/blog'), '')
  assert.equal(blogSlugFromPath('/blog/index.html'), '')
  assert.equal(blogSlugFromPath('/blog/a-post/'), 'a-post')
  assert.equal(blogSlugFromPath('/blog/a-post'), 'a-post')
  assert.equal(blogSlugFromPath('/blog/a-post/index.html'), 'a-post')
  assert.equal(blogSlugFromPath('/tools/'), null)
})

test('the build and dev server serve the blog entry', () => {
  const config = readFileSync(new URL('../../vite.config.js', import.meta.url), 'utf8')
  assert.match(config, /blog: fileURLToPath\(new URL\('\.\/blog\/index\.html'/)
  assert.match(config, /blogPages\(devPanels, env\.SITE_URL\)/)
  const html = readFileSync(new URL('../../blog/index.html', import.meta.url), 'utf8')
  for (const marker of ['<!-- blog-head -->', '<!-- blog-body -->', '<meta name="description" content="']) assert.ok(html.includes(marker), marker)
})

test('markdown tables', () => {
  const { html } = renderMarkdown('| A | B | C |\n|---|:-:|--:|\n| x **y** | z |\nafter\n\n| not a table\ntext')
  assert.match(html, /<table><thead><tr><th>A<\/th><th style="text-align:center">B<\/th><th style="text-align:right">C<\/th><\/tr><\/thead>/)
  assert.match(html, /<tr><td>x <strong>y<\/strong><\/td><td style="text-align:center">z<\/td><td style="text-align:right"><\/td><\/tr>/)
  assert.match(html, /<\/table><\/div>\n<p>after<\/p>/)
  assert.match(html, /<p>\| not a table text<\/p>/)
})
