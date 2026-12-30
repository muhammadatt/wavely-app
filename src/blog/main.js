/**
 * Entry for the blog (`blog/index.html`, served at `/blog/` and
 * `/blog/<slug>/`). The posts are the Markdown in `src/content/blog/` —
 * imported raw, so in `vite dev` saving a post reloads the page with the edit.
 *
 * The production build writes every post's HTML into its own copy of this
 * entry (vite.config.js) with the same functions (`posts.js`), so the text is
 * already there before this runs; re-rendering it here changes nothing.
 */
import {
  makePost, postSlugFromFile, publishedPosts, blogSlugFromPath, renderPostPage, renderIndexPage, postPageTitle, BLOG_URL,
} from './posts.js'
import { installVideoEmbeds } from './video.js'
import { captureAttribution } from '../platform/attribution.js'

// Where this visit came from, for a signup later in it (src/platform/attribution.js).
captureAttribution()

const sources = import.meta.glob('../content/blog/*.md', { query: '?raw', import: 'default', eager: true })
const devBuild = import.meta.env.DEV || import.meta.env.VITE_DEV_PANELS === '1'

const all = []
for (const [path, source] of Object.entries(sources)) {
  const slug = postSlugFromFile(path)
  if (!slug) continue
  try {
    all.push(makePost(slug, source))
  } catch (err) {
    console.error(err) // a broken post in dev: show the rest
  }
}
const posts = publishedPosts(all, devBuild)

const root = document.getElementById('blog')
installVideoEmbeds(root)
const slug = blogSlugFromPath(location.pathname)
const post = slug ? posts.find(p => p.slug === slug) : null

if (slug === '' || slug === null) {
  root.innerHTML = renderIndexPage(posts)
  document.title = 'Blog | Crisp.fm'
} else if (post) {
  root.innerHTML = renderPostPage(post, posts)
  document.title = postPageTitle(post)
  // A #fragment on load points into text that did not exist until now.
  if (location.hash) {
    let target = location.hash.slice(1)
    try { target = decodeURIComponent(target) } catch { /* malformed escape: try it raw */ }
    document.getElementById(target)?.scrollIntoView()
  }
} else if (!root.children.length) {
  document.title = 'Not found | Crisp.fm'
  root.innerHTML = `<header class="bl-head"><h1>Post not found</h1><p class="bl-lead"><a href="${BLOG_URL}">See every post</a></p></header>`
}
