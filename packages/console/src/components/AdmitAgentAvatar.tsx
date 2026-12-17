import React from 'react';
import type { AvatarMood } from '../views/tour-model.js';

/** TOUR-1: the Manager as a small SVG avatar. The mood only switches CSS classes, so reduced motion (which disables them) leaves it still. */
export const AdmitAgentAvatar: React.FC<{ mood: AvatarMood; size?: number }> = ({ mood, size = 72 }) => (
  <svg
    role="img"
    aria-label="The Factory Manager"
    data-testid="tour-avatar"
    data-mood={mood}
    width={size}
    height={size}
    viewBox="0 0 64 64"
    className={`tour-avatar tour-avatar-${mood} shrink-0`}
  >
    <line x1="32" y1="6" x2="32" y2="14" stroke="#64748b" strokeWidth="2" />
    <circle cx="32" cy="5" r="3" fill="#10b981" className="tour-avatar-lamp" />
    <rect x="10" y="14" width="44" height="38" rx="10" fill="#e2e8f0" stroke="#475569" strokeWidth="2" />
    <g className="tour-avatar-eyes">
      <circle cx="23" cy="30" r="4" fill="#0f172a" />
      <circle cx="41" cy="30" r="4" fill="#0f172a" />
    </g>
    {mood === 'celebrating' ? (
      <path d="M22 40 Q32 50 42 40" fill="none" stroke="#0f172a" strokeWidth="3" strokeLinecap="round" />
    ) : (
      <rect x="25" y="39" width="14" height={mood === 'talking' ? 6 : 3} rx="2" fill="#0f172a" className="tour-avatar-mouth" />
    )}
    <rect x="18" y="52" width="28" height="8" rx="3" fill="#94a3b8" />
  </svg>
);
