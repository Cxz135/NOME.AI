import { render, screen } from '@testing-library/react'
import { describe, expect, test } from 'vitest'
import RichText, { normalizeMathDelimiters } from './RichText'

describe('normalizeMathDelimiters', () => {
  test('converts standard LaTeX delimiters while preserving inline and fenced code blocks', () => {
    const raw = [
      '受力公式为 \\(F = qE\\)，展开写法：',
      '\\[E = \\frac{F}{q}\\]',
      '代码里保留 `\\(x\\)` 不被替换：',
      '```tex',
      '\\[a + b\\]',
      '```',
    ].join('\n')
    const out = normalizeMathDelimiters(raw)
    expect(out).toContain('$F = qE$')
    expect(out).toContain('$$\nE = \\frac{F}{q}\n$$')
    expect(out).toContain('`\\(x\\)`')
    expect(out).toContain('```tex\n\\[a + b\\]\n```')
  })
})

describe('RichText', () => {
  test('renders Markdown formatting and KaTeX inline/display physics equations', () => {
    const { container } = render(
      <RichText
        content={
          '### 核心结论\n\n负电荷满足 **受力反向**：\\(F = qE\\)\n\n\\[E = \\frac{F}{q}\\]\n\n- 第一步：标出电场方向\n- 第二步：判断电荷符号'
        }
      />,
    )
    expect(screen.getByText('核心结论')).toBeVisible()
    expect(screen.getByText('受力反向').tagName).toBe('STRONG')
    expect(screen.getByText('第一步：标出电场方向')).toBeVisible()
    expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2)
    expect(container.querySelector('.katex-display')).not.toBeNull()
  })

  test('does not crash on malformed LaTeX expressions', () => {
    const { container } = render(<RichText content={'公式错误示例：$\\unknownmacro{x}$ 仍可正常阅读'} />)
    expect(container.textContent).toContain('仍可正常阅读')
  })
})
