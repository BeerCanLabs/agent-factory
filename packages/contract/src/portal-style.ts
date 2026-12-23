// TSK-523 (GAP-428): the BeerCanLabs Product Portal look, in one place. The factory sign-in pages (TSK-519), the
// console's light and dark themes and the first-run setup page all read their colours and type from here.
// This module has no imports, so the console image can carry it on its own (it runs the setup page from source).

/** The Portal colours, as the sign-in pages use them. */
export const PORTAL_COLORS = {
  /** Page background. */
  navy: '#040c18',
  /** Top of the page background gradient. */
  navyTop: '#061322',
  /** A card on the navy page (the sign-in card is this at 86% over the page). */
  card: '#071424',
  /** Body text. */
  text: '#e8f1f5',
  /** Headings and the wordmark. */
  heading: '#ffffff',
  /** Subtitles and quieter text. */
  muted: '#a9cbd6',
  /** Buttons. */
  teal: '#14b8a6',
  /** A button under the pointer. */
  tealHover: '#2dd4bf',
  /** Text on a teal button. */
  onTeal: '#04131c',
  /** Links. */
  link: '#5eead4',
  /** Inline code. */
  code: '#bfe9e3',
  /** The faint grid and card borders are this sky blue at low opacity. */
  sky: '#38bdf8',
  /** Error text. */
  error: '#fca5a5',
} as const;

/** The Portal type. */
export const PORTAL_FONTS = {
  sans: 'system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif',
  mono: 'ui-monospace,SFMono-Regular,Menlo,monospace',
} as const;

const C = PORTAL_COLORS;

/** The shared sign-in stylesheet: dark navy, a teal glow, a faint sky-blue grid, a bordered card and teal buttons. */
export const SIGN_IN_CSS = [
  '*{box-sizing:border-box}',
  'html,body{margin:0;min-height:100%}',
  `body{font:16px/1.5 ${PORTAL_FONTS.sans};color:${C.text};background-color:${C.navy};background-image:radial-gradient(circle at 92% 14%,rgba(20,184,166,.22),transparent 44%),linear-gradient(rgba(56,189,248,.055) 1px,transparent 1px),linear-gradient(90deg,rgba(56,189,248,.055) 1px,transparent 1px),linear-gradient(180deg,${C.navyTop} 0%,${C.navy} 100%);background-size:auto,32px 32px,32px 32px,auto;background-attachment:fixed;min-height:100vh}`,
  '.top{display:flex;align-items:center;justify-content:space-between;padding:18px 32px;border-bottom:1px solid rgba(56,189,248,.14)}',
  `.wordmark{font-weight:700;font-size:18px;letter-spacing:.3px;color:#fff;text-decoration:none}`,
  '.wrap{max-width:520px;margin:0 auto;padding:48px 32px}',
  `h1{font-size:40px;line-height:1.15;margin:0 0 8px;color:#fff}`,
  `.sub{color:${C.muted};font-size:18px;margin:0 0 28px}`,
  '.card{background:rgba(7,20,36,.86);border:1px solid rgba(56,189,248,.22);border-radius:18px;padding:22px 24px}',
  'h1+.card{margin-top:24px}',
  '.card p{margin:0 0 .75rem}',
  '.card p:last-child{margin-bottom:0}',
  'ul.idps{list-style:none;margin:0;padding:0}',
  'ul.idps li+li{margin-top:.75rem}',
  `.btn,button{display:inline-block;background:${C.teal};color:${C.onTeal};border:0;border-radius:12px;padding:12px 22px;font:inherit;font-weight:700;text-decoration:none;cursor:pointer}`,
  'ul.idps .btn{display:block;text-align:center}',
  `.btn:hover,button:hover{background:${C.tealHover}}`,
  `.btn:focus-visible,button:focus-visible{outline:2px solid ${C.text};outline-offset:2px}`,
  `button.secondary{background:transparent;color:${C.text};border:1px solid rgba(56,189,248,.35)}`,
  'button.secondary:hover{background:rgba(56,189,248,.08)}',
  `.error{color:${C.error}}`,
  `a{color:${C.link}}`,
  `code{font-family:${PORTAL_FONTS.mono};font-size:.85em;color:${C.code}}`,
].join('');

/** A colour scale, Tailwind style: 50 (lightest) to 950 (darkest). */
export type Scale = Record<'50' | '100' | '200' | '300' | '400' | '500' | '600' | '700' | '800' | '900' | '950', string>;

/**
 * The console's neutral scale (it replaces Tailwind's slate): Portal-tinted greys from the sign-in text colour down to
 * the Portal navy. The same in both themes: the light theme reads it from 50 up, the dark theme from 950 down.
 */
export const PORTAL_NEUTRAL: Scale = {
  '50': '#f3f8fa',
  '100': C.text,
  '200': '#cddfe6',
  '300': C.muted,
  '400': '#87a8b5',
  '500': '#4e717f',
  '600': '#3d5f6d',
  '700': '#284755',
  '800': '#152a3b',
  '900': '#0a1a2b',
  '950': C.navy,
};

/**
 * The console's accent scale (it replaces indigo, purple, violet and brand), per theme. Dark: 600 is the Portal button
 * teal and 500 its hover, so `bg-*-600 hover:bg-*-500` buttons match the sign-in buttons (with navy text, see
 * PORTAL_ON_ACCENT). Light: one step deeper, so white text on 600 and 600 text on white both pass 4.5:1.
 */
export const PORTAL_ACCENT: { light: Scale; dark: Scale } = {
  light: {
    '50': '#effcf9',
    '100': '#ccf7ef',
    '200': '#99ede0',
    '300': '#5ed9c8',
    '400': '#22b5a3',
    '500': '#0c8177',
    '600': '#0b7268',
    '700': '#0b5c55',
    '800': '#0d4945',
    '900': '#0e3d3a',
    '950': '#032523',
  },
  dark: {
    '50': '#f0fdfa',
    '100': '#ccfbf1',
    '200': '#99f6e4',
    '300': C.link,
    '400': C.tealHover,
    '500': C.tealHover,
    '600': C.teal,
    '700': '#0d9488',
    '800': '#115e59',
    '900': '#134e4a',
    '950': '#042f2e',
  },
};

/** Text on a solid accent button (accent 500 to 700) in each theme: white on the deeper light teal, navy on the Portal teal. */
export const PORTAL_ON_ACCENT = { light: '#ffffff', dark: C.onTeal } as const;

/** `#rrggbb` to `r g b`, the form a Tailwind `rgb(var(--x) / <alpha-value>)` colour reads. */
export function rgbChannels(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
}

/** The CSS custom properties the console theme reads, for one theme: `--portal-neutral-50` ... `--portal-accent-950`. */
export function portalThemeVars(theme: 'light' | 'dark'): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(PORTAL_NEUTRAL)) vars[`--portal-neutral-${k}`] = rgbChannels(v);
  for (const [k, v] of Object.entries(PORTAL_ACCENT[theme])) vars[`--portal-accent-${k}`] = rgbChannels(v);
  vars['--portal-on-accent'] = rgbChannels(PORTAL_ON_ACCENT[theme]);
  return vars;
}

/** WCAG 2 relative luminance of `#rrggbb`. */
export function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

/** WCAG 2 contrast ratio of two opaque colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** `fg` at `alpha` over `bg`, both `#rrggbb`: the opaque colour a translucent badge background shows. */
export function over(fg: string, alpha: number, bg: string): string {
  const f = Number.parseInt(fg.slice(1), 16);
  const b = Number.parseInt(bg.slice(1), 16);
  const ch = (s: number) => Math.round(((f >> s) & 255) * alpha + ((b >> s) & 255) * (1 - alpha));
  return `#${((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, '0')}`;
}

/** A text colour on a background, as the console and the Portal pages pair them. */
export interface TokenPair {
  name: string;
  fg: string;
  bg: string;
}

/**
 * Every text and badge pairing the console and the Portal pages use, by theme: body and muted text on the page and on
 * cards, accent text and links, button text on buttons, and the badge pairs (`bg-*-100 text-*-700` in light,
 * `bg-*-900/40 text-*-300` in dark). Each must reach WCAG 4.5:1 (portal-style.test.ts).
 */
export function portalTokenPairs(): TokenPair[] {
  const N = PORTAL_NEUTRAL;
  const pairs: TokenPair[] = [
    { name: 'sign-in text on navy', fg: C.text, bg: C.navy },
    { name: 'sign-in subtitle on navy', fg: C.muted, bg: C.navy },
    { name: 'sign-in muted on card', fg: C.muted, bg: C.card },
    { name: 'sign-in link on card', fg: C.link, bg: C.card },
    { name: 'sign-in code on card', fg: C.code, bg: C.card },
    { name: 'sign-in error on card', fg: C.error, bg: C.card },
    { name: 'sign-in button text', fg: C.onTeal, bg: C.teal },
    { name: 'sign-in button text, hover', fg: C.onTeal, bg: C.tealHover },
  ];
  for (const theme of ['light', 'dark'] as const) {
    const A = PORTAL_ACCENT[theme];
    const on = PORTAL_ON_ACCENT[theme];
    const page = theme === 'light' ? N['50'] : N['950'];
    const card = theme === 'light' ? '#ffffff' : N['900'];
    const text = theme === 'light' ? N['900'] : N['100'];
    const muted = theme === 'light' ? [N['500'], N['600'], N['700']] : [N['300'], N['400']];
    const accentText = theme === 'light' ? [A['600'], A['700'], A['800']] : [A['300'], A['400']];
    const t = (s: string) => `${theme} ${s}`;
    pairs.push({ name: t('text on page'), fg: text, bg: page }, { name: t('text on card'), fg: text, bg: card });
    for (const m of muted) pairs.push({ name: t(`muted ${m} on page`), fg: m, bg: page }, { name: t(`muted ${m} on card`), fg: m, bg: card });
    for (const a of accentText) pairs.push({ name: t(`accent text ${a} on page`), fg: a, bg: page }, { name: t(`accent text ${a} on card`), fg: a, bg: card });
    for (const shade of ['500', '600', '700'] as const) pairs.push({ name: t(`button text on accent ${shade}`), fg: on, bg: A[shade] });
    if (theme === 'light') {
      pairs.push({ name: t('accent badge 700 on 100'), fg: A['700'], bg: A['100'] }, { name: t('accent badge 700 on 50'), fg: A['700'], bg: A['50'] }, { name: t('neutral badge 700 on 100'), fg: N['700'], bg: N['100'] });
    } else {
      pairs.push(
        { name: t('accent badge 300 on 900/40'), fg: A['300'], bg: over(A['900'], 0.4, card) },
        { name: t('accent badge 300 on 950/60'), fg: A['300'], bg: over(A['950'], 0.6, card) },
        { name: t('neutral badge 300 on 800'), fg: N['300'], bg: N['800'] },
      );
    }
  }
  return pairs;
}

/** WCAG 2 AA for normal text. */
export const MIN_CONTRAST = 4.5;
