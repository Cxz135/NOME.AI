/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        // Warm archival paper canvas & elevated surfaces
        'warm-paper': '#F6F4EF',
        sand: '#F6F4EF',
        'paper-inset': '#FAF8F4',
        'paper-hover': '#EFECE4',
        'pure-surface': '#FFFFFF',
        // Typography inks (AA+ >= 4.5:1 on both paper & white)
        'deep-ink': '#1A1916',
        'warm-stone': '#5C5852',
        'muted-stone': '#78736B',
        // Hairlines & dividers
        'whisper-line': '#E6E2D8',
        'strong-line': '#D5CFC3',
        // Mineral teal primary accent (5.45:1 contrast with white text)
        'deep-teal': '#0F766E',
        'deep-teal-hover': '#115E59',
        'teal-tint': '#EDF7F5',
        'teal-border': '#BBE0DA',
        // Low-saturation academic semantics
        'alert-amber': '#B45309',
        'amber-tint': '#FDF6E7',
        'amber-border': '#EED7A6',
        'success-green': '#166534',
        'green-tint': '#EEF8F1',
        'green-border': '#C2E5CD',
        'error-red': '#B91C1C',
        'red-tint': '#FDF2F2',
        'red-border': '#F2C6C6',
      },
      fontFamily: {
        serif: ['Newsreader', 'Noto Serif SC', 'Songti SC', 'Georgia', 'serif'],
        sans: ['Inter', '-apple-system', 'BlinkMacSystemFont', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      maxWidth: {
        'max-width': '1200px',
        content: '760px',
      },
      borderRadius: {
        card: '1rem',
        comp: '0.625rem',
      },
      boxShadow: {
        none: 'none',
        paper: '0 1px 2px rgba(26, 25, 22, 0.04), 0 0 0 1px rgba(26, 25, 22, 0.02)',
        'paper-md': '0 4px 14px -4px rgba(26, 25, 22, 0.07), 0 1px 2px rgba(26, 25, 22, 0.04)',
        'paper-lg': '0 14px 32px -12px rgba(26, 25, 22, 0.12), 0 2px 6px rgba(26, 25, 22, 0.04)',
      },
      keyframes: {
        shimmer: {
          '0%': { backgroundPosition: '-400px 0' },
          '100%': { backgroundPosition: '400px 0' },
        },
        'soft-pulse': {
          '0%, 100%': { opacity: 0.45 },
          '50%': { opacity: 1 },
        },
      },
      animation: {
        shimmer: 'shimmer 1.4s infinite linear',
        'soft-pulse': 'soft-pulse 1.6s ease-in-out infinite',
      },
    },
  },
  plugins: [],
}
