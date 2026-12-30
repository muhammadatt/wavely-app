/**
 * Click-to-load YouTube videos in blog posts. The Markdown renderer writes a
 * poster image inside a link to the video (`a.video-link[data-youtube]`); a
 * plain click swaps it for the player, so a post requests nothing from YouTube
 * until the reader asks for the video. With scripts off, or on a modified click
 * (new tab), it stays an ordinary link.
 */

/** The privacy-enhanced player, starting at once: the reader has pressed play. */
export const youtubeEmbedUrl = id => `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&playsinline=1&rel=0`

export function installVideoEmbeds(root) {
  root.addEventListener('click', event => {
    const link = event.target.closest?.('a.video-link[data-youtube]')
    if (!link || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    const frame = document.createElement('iframe')
    frame.title = link.querySelector('img')?.alt || 'YouTube video'
    frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen'
    frame.allowFullscreen = true
    // The player refuses to start when it is sent no referrer.
    frame.referrerPolicy = 'strict-origin-when-cross-origin'
    frame.src = youtubeEmbedUrl(link.dataset.youtube)
    link.replaceWith(frame)
    frame.focus()
  })
}
