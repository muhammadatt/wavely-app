/**
 * A small Markdown renderer for the legal pages (`src/content/legal/*.md`).
 *
 * Deliberately limited to what a policy document needs, so it can run both in
 * the browser (the page) and in Node (the build pre-renders each page into its
 * HTML for crawlers and no-JS readers) with no dependency:
 *
 *   # … ####        headings (each gets an id for #anchors)
 *   - / * / 1.      bullet and numbered lists (one level)
 *   > …             a callout
 *   ---             a rule
 *   | a | b |       a table: a header row, a `|---|:---:|` row, then body rows
 *   ![alt](/src.jpg "caption")   an image, alone on its line: a <figure>, the
 *                   caption (optional) under it; site paths and https only
 *   [![alt](/poster.jpg)](https://youtu.be/<id> "caption")   a YouTube video,
 *                   alone on its line: the poster image as a link, which
 *                   `src/blog/video.js` swaps for the player on a click
 *   **bold**, _italic_ / *italic*, `code`, [text](url), bare https:// links
 *   <!-- … -->      comments — notes for editors, never shown
 *
 * Every character of the source is HTML-escaped before the inline rules run,
 * so a stray `<` in the text can never become markup.
 */

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** `Your rights (EEA & UK)` → `your-rights-eea-uk`. */
export function slugify(text) {
  return text.toLowerCase().replace(/<[^>]*>/g, '').replace(/&[a-z]+;/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** The video id in a YouTube link (`youtu.be/…`, `watch?v=…`, `/embed/…`, `/shorts/…`), or null. */
export function youtubeId(url) {
  const m = /^https:\/\/(?:youtu\.be\/|(?:www\.)?youtube\.com\/(?:watch\?(?:[^#]*&)?v=|embed\/|shorts\/))([\w-]{11})(?![\w-])/.exec(url)
  return m ? m[1] : null
}

function inline(raw) {
  let s = esc(raw)
  // Code spans and URLs are set aside as placeholders before the emphasis
  // rules run, so a `_` or `*` inside them is never read as markup.
  const held = []
  const hold = html => `\u0000${held.push(html) - 1}\u0000`
  s = s.replace(/`([^`]+)`/g, (_, c) => hold(`<code>${c}</code>`))
  // A link's text keeps its emphasis; only the opening tag is held.
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, href) => {
    const safe = /^(https?:|mailto:|\/|#)/i.test(href) ? href : '#'
    return `${hold(`<a href="${safe}">`)}${text}</a>`
  })
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)\u0000]+[^\s<).,;:\u0000])/g, (_, pre, url) => `${pre}${hold(`<a href="${url}">${url}</a>`)}`)
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/(^|[^\w*])\*([^*\s][^*]*)\*(?!\w)/g, '$1<em>$2</em>')
  s = s.replace(/(^|[^\w])_([^_\s][^_]*)_(?!\w)/g, '$1<em>$2</em>')
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => held[i])
}

/**
 * Render Markdown to HTML. Returns `{ html, title }` — the title is the first
 * `#` heading's text, for the page's <title>.
 */
export function renderMarkdown(source) {
  const text = String(source).replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '')
  const lines = text.split('\n')
  const out = []
  const used = new Set()
  let title = ''
  let para = []
  let list = null // { tag, items: [] }
  let quote = []
  let table = null // { head: [], align: [], rows: [] }, or { pending: line }

  const flushPara = () => {
    if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`)
    para = []
  }
  const flushList = () => {
    if (list) out.push(`<${list.tag}>${list.items.map(i => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`)
    list = null
  }
  const flushQuote = () => {
    if (quote.length) out.push(`<blockquote><p>${inline(quote.join(' '))}</p></blockquote>`)
    quote = []
  }
  const cells = row => row.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
  const flushTable = () => {
    if (table?.pending) para.push(table.pending)
    else if (table) {
      const td = (tag, c, i) => `<${tag}${table.align[i] ? ` style="text-align:${table.align[i]}"` : ''}>${inline(c)}</${tag}>`
      out.push(`<div class="table-wrap"><table><thead><tr>${table.head.map((c, i) => td('th', c, i)).join('')}</tr></thead>`
        + `<tbody>${table.rows.map(r => `<tr>${table.head.map((_, i) => td('td', r[i] ?? '', i)).join('')}</tr>`).join('')}</tbody></table></div>`)
    }
    table = null
  }
  const flushAll = () => { flushTable(); flushPara(); flushList(); flushQuote() }

  for (const line of lines) {
    const t = line.trim()
    let m
    if (!t) { flushAll(); continue }
    // A table: a `|` row is held until the next line shows whether it is a
    // header (followed by `|---|`) or just text that starts with a bar.
    if (table?.pending) {
      if (/^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(t)) {
        const head = cells(table.pending)
        const align = cells(t).map(c => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''))
        table = { head, align, rows: [] }
        continue
      }
      flushTable()
    } else if (table) {
      if (t.startsWith('|')) { table.rows.push(cells(t)); continue }
      flushTable()
    }
    if (t.startsWith('|') && !para.length && !list && !quote.length) { table = { pending: t }; continue }
    // A poster image linking to a YouTube video. Nothing is fetched from YouTube
    // here: without scripts it is a plain link to the video.
    if ((m = /^\[!\[([^\]]*)\]\((\/[^)\s]+)\)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)$/.exec(t)) && youtubeId(m[3])) {
      flushAll()
      const id = youtubeId(m[3])
      const cap = m[4] ? `<figcaption>${inline(m[4])}</figcaption>` : ''
      out.push(`<figure class="video"><a class="video-link" href="https://www.youtube.com/watch?v=${id}" data-youtube="${id}">`
        + `<img src="${esc(m[2])}" alt="${esc(m[1])}" loading="lazy" decoding="async" />`
        + `<span class="video-play" aria-hidden="true"><svg viewBox="0 0 24 24" width="30" height="30"><path d="M8 5v14l11-7z" fill="currentColor"/></svg></span></a>${cap}</figure>`)
      continue
    }
    if ((m = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)$/.exec(t))) {
      flushAll()
      const src = /^(https:|\/)/i.test(m[2]) ? esc(m[2]) : ''
      if (src) {
        const cap = m[3] ? `<figcaption>${inline(m[3])}</figcaption>` : ''
        out.push(`<figure><img src="${src}" alt="${esc(m[1])}" loading="lazy" decoding="async" />${cap}</figure>`)
      }
      continue
    }
    if ((m = /^(#{1,4})\s+(.*)$/.exec(t))) {
      flushAll()
      const level = m[1].length
      const html = inline(m[2])
      if (level === 1 && !title) title = m[2].replace(/[*_`]/g, '')
      // Unique even against a heading whose own text ends in "-2".
      const base = slugify(html) || 'section'
      let id = base
      for (let n = 2; used.has(id); n++) id = `${base}-${n}`
      used.add(id)
      out.push(`<h${level} id="${id}">${html}</h${level}>`)
      continue
    }
    if (/^(-{3,}|\*{3,})$/.test(t)) { flushAll(); out.push('<hr />'); continue }
    if ((m = /^>\s?(.*)$/.exec(t))) { flushPara(); flushList(); quote.push(m[1]); continue }
    if ((m = /^([-*]|\d+[.)])\s+(.*)$/.exec(t))) {
      flushPara(); flushQuote()
      const tag = /\d/.test(m[1]) ? 'ol' : 'ul'
      if (list && list.tag !== tag) flushList()
      if (!list) list = { tag, items: [] }
      list.items.push(m[2])
      continue
    }
    // An indented line under a list item continues that item.
    if (list && /^\s+/.test(line)) { list.items[list.items.length - 1] += ' ' + t; continue }
    if (quote.length) { quote.push(t); continue }
    flushList()
    para.push(t)
  }
  flushAll()
  return { html: out.join('\n'), title }
}
