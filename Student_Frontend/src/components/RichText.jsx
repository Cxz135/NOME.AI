import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'

const CODE_SEGMENT = /(```[\s\S]*?```|`[^`\n]+`)/g
const DISPLAY_LATEX = /\\\[([\s\S]+?)\\\]/g
const INLINE_LATEX = /\\\(([^\n]+?)\\\)/g

/**
 * Convert standard LaTeX delimiters (`\[...\]` and `\(...\)`) into remark-math
 * delimiters (`$$...$$` and `$...$`) without touching fenced or inline code blocks.
 */
export function normalizeMathDelimiters(source) {
  if (typeof source !== 'string' || !source) return ''
  return source
    .split(CODE_SEGMENT)
    .map((segment, index) => {
      if (index % 2 === 1) return segment
      return segment
        .replace(DISPLAY_LATEX, (_, body) => `\n$$\n${body.trim()}\n$$\n`)
        .replace(INLINE_LATEX, (_, body) => `$${body.trim()}$`)
    })
    .join('')
}

const remarkPlugins = [remarkGfm, remarkMath]
const rehypePlugins = [[rehypeKatex, { strict: false, throwOnError: false }]]

const markdownComponents = {
  p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0 leading-[1.75]">{children}</p>,
  h1: ({ children }) => <h3 className="mt-4 mb-2 first:mt-0 font-serif text-base font-semibold text-deep-ink">{children}</h3>,
  h2: ({ children }) => <h4 className="mt-3.5 mb-1.5 first:mt-0 font-serif text-[15px] font-semibold text-deep-ink">{children}</h4>,
  h3: ({ children }) => <h5 className="mt-3 mb-1 first:mt-0 text-sm font-semibold text-deep-ink">{children}</h5>,
  ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ol>,
  li: ({ children }) => <li className="leading-[1.7]">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-2.5 border-l-2 border-deep-teal/60 bg-paper-inset/70 pl-3.5 pr-3 py-2 text-warm-stone rounded-r-lg">
      {children}
    </blockquote>
  ),
  strong: ({ children }) => <strong className="font-semibold text-deep-ink">{children}</strong>,
  hr: () => <hr className="my-3 border-whisper-line" />,
  code: ({ className, children, ...props }) => {
    const isBlock = Boolean(className)
    if (isBlock) {
      return (
        <code className={`${className} font-mono text-xs leading-6`} {...props}>
          {children}
        </code>
      )
    }
    return (
      <code className="rounded bg-paper-inset border border-whisper-line/80 px-1.5 py-0.5 font-mono text-[0.88em] text-deep-teal" {...props}>
        {children}
      </code>
    )
  },
  pre: ({ children }) => (
    <pre className="my-2.5 overflow-x-auto rounded-xl border border-whisper-line bg-paper-inset p-3 text-xs leading-6 text-deep-ink">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto rounded-lg border border-whisper-line">
      <table className="w-full border-collapse text-left text-xs sm:text-sm">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-paper-inset text-deep-ink">{children}</thead>,
  th: ({ children }) => <th className="border-b border-whisper-line px-3 py-2 font-semibold">{children}</th>,
  td: ({ children }) => <td className="border-b border-whisper-line/70 px-3 py-2 align-top">{children}</td>,
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-deep-teal underline decoration-deep-teal/35 underline-offset-4 hover:decoration-deep-teal"
    >
      {children}
    </a>
  ),
}

export default function RichText({ content, className = 'text-[15px] text-deep-ink' }) {
  if (!content) return null
  const normalized = normalizeMathDelimiters(content)
  return (
    <div className={`zb-richtext [overflow-wrap:anywhere] ${className}`}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={markdownComponents}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  )
}
