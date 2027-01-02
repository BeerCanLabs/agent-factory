// TSK-523 (GAP-428): the console wears the Product Portal look. Its colours come from the shared Portal tokens
// (@beercanlabs/factory-contract/portal-style, the same module the sign-in pages are built from): `slate` is the
// Portal navy scale and `indigo`, `purple`, `violet` and `brand` are the Portal teal, so no view changes its classes.
// Each shade is a CSS variable set per theme, because the light theme needs a deeper teal than the dark one.
import { PORTAL_ACCENT, PORTAL_FONTS, portalThemeVars } from '@beercanlabs/factory-contract/portal-style';
import plugin from 'tailwindcss/plugin';

const shades = Object.keys(PORTAL_ACCENT.light);
const scale = (name) => Object.fromEntries(shades.map((s) => [s, `rgb(var(--portal-${name}-${s}) / <alpha-value>)`]));
const accent = scale('accent');

/** Solid accent backgrounds that carry `text-white` in the views: the text takes the theme's on-accent colour instead. */
const solidAccent = ['indigo', 'purple', 'violet', 'brand'].flatMap((c) => ['500', '600', '700'].map((s) => `.bg-${c}-${s}.text-white`));

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        slate: scale('neutral'),
        indigo: accent,
        purple: accent,
        violet: accent,
        brand: accent,
      },
      fontFamily: {
        sans: PORTAL_FONTS.sans.split(','),
        mono: PORTAL_FONTS.mono.split(','),
      },
    },
  },
  plugins: [
    plugin(({ addBase }) => {
      addBase({
        ':root': portalThemeVars('light'),
        '.dark': portalThemeVars('dark'),
        [solidAccent.join(',')]: { color: 'rgb(var(--portal-on-accent))' },
      });
    }),
  ],
};
