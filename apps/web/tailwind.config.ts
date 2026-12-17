import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        bg: 'var(--df-bg)',
        'bg-secondary': 'var(--df-bg-secondary)',
        surface: 'var(--df-surface)',
        'surface-muted': 'var(--df-surface-muted)',
        'surface-elevated': 'var(--df-surface-elevated)',
        border: 'var(--df-border)',
        'border-strong': 'var(--df-border-strong)',
        ink: 'var(--df-text)',
        'ink-secondary': 'var(--df-text-secondary)',
        'ink-muted': 'var(--df-text-muted)',
        accent: 'var(--df-accent)',
        'accent-hover': 'var(--df-accent-hover)',
        'accent-soft': 'var(--df-accent-soft)',
        success: 'var(--df-success)',
        warning: 'var(--df-warning)',
        danger: 'var(--df-danger)',
      },
      fontFamily: {
        sans: ['var(--df-font-sans)'],
        mono: ['var(--df-font-mono)'],
      },
      borderRadius: {
        token: 'var(--df-radius-md)',
        'token-lg': 'var(--df-radius-lg)',
      },
    },
  },
  plugins: [],
};

export default config;
