import DOMPurify from 'dompurify'
import katex from 'katex'
import { Marked, type TokenizerAndRendererExtension } from 'marked'
import 'katex/dist/katex.min.css'

const sanitizerOptions = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['img', 'iframe', 'video', 'audio', 'style'],
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

function mathExtension(level: 'block' | 'inline'): TokenizerAndRendererExtension {
  const name = level === 'block' ? 'displayMath' : 'inlineMath'
  return {
    name,
    level,
    start(source) {
      return source.search(level === 'block' ? /(?:^|\n)[ \t]*(?:\$\$|\\\[)/ : /\$|\\[([]/)
    },
    tokenizer(source) {
      const display = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])/.exec(source)
      const match = level === 'block'
        ? display && /^(?:[ \t]*\n|[ \t]*$)/.test(source.slice(display[0].length)) ? display : null
        : display || /^(?:\\\((.+?)\\\)|\$(?![\s$])((?:\\.|[^\\$\n])+?)(?<!\s)\$(?![\d$]))/.exec(source)
      const formula = (match?.[1] ?? match?.[2])?.trim()
      if (!match || !formula) return
      return { type: name, raw: match[0], formula, display: Boolean(display) }
    },
    renderer(token) {
      return '<span data-shotai-math="' + token.index + '"></span>'
    },
  }
}

const answerMarkdown = new Marked({
  gfm: true,
  breaks: true,
  extensions: [mathExtension('block'), mathExtension('inline')],
  renderer: {
    code({ text, lang }) {
      const language = escapeHtml((lang || '代码').split(/\s+/)[0])
      return [
        '<div class="answer-code"><div class="answer-code-heading">',
        '<span>' + language + '</span>',
        '<button type="button" data-copy-code>复制代码</button></div>',
        '<pre><code>' + escapeHtml(text) + '</code></pre></div>',
      ].join('')
    },
  },
})

export function renderAnswerText(value: string) {
  const math: Array<{ formula: string; display: boolean; raw: string }> = []
  const html = answerMarkdown.parse(value.replace(/^[\u200B\u200C\u200D\u200E\u200F\uFEFF]/, ''), {
    async: false,
    walkTokens(token) {
      if (token.type !== 'inlineMath' && token.type !== 'displayMath') return
      token.index = math.length
      math.push({ formula: token.formula, display: token.display, raw: token.raw })
    },
  })
  if (!math.length) return DOMPurify.sanitize(html, sanitizerOptions)

  const fragment = DOMPurify.sanitize(html, { ...sanitizerOptions, RETURN_DOM_FRAGMENT: true })
  for (const element of fragment.querySelectorAll<HTMLElement>('span[data-shotai-math]')) {
    const entry = math[Number(element.dataset.shotaiMath)]
    if (!entry) continue
    try {
      katex.render(entry.formula, element, {
        displayMode: entry.display, trust: false, maxExpand: 1000, maxSize: 20,
      })
    } catch {
      element.textContent = entry.raw
    }
    element.removeAttribute('data-shotai-math')
  }
  const container = document.createElement('template')
  container.content.append(fragment)
  return container.innerHTML
}
