import React from 'react';
import type { AvatarMood } from '../views/tour-model.js';

/** The Factory Manager as a polished portrait. Mood only switches CSS classes, so reduced motion leaves it still. */
export const AdmitAgentAvatar: React.FC<{ mood: AvatarMood; size?: number }> = ({ mood, size = 72 }) => {
  const uid = React.useId().replace(/:/g, '');
  return (
  <svg
    role="img"
    aria-label="The Factory Manager"
    data-testid="tour-avatar"
    data-mood={mood}
    width={size}
    height={size}
    viewBox="0 0 80 80"
    className={`tour-avatar tour-avatar-${mood} shrink-0`}
  >
    <defs>
      <linearGradient id={`${uid}-face`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor="#f8fafc" />
        <stop offset="100%" stopColor="#dbe4ee" />
      </linearGradient>
      <linearGradient id={`${uid}-shell`} x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stopColor="#0f766e" />
        <stop offset="100%" stopColor="#115e59" />
      </linearGradient>
    </defs>
    <circle cx="40" cy="40" r="38" fill={`url(#${uid}-shell)`} />
    <circle cx="40" cy="40" r="33" fill="#ecfdf5" />
    <rect x="18" y="20" width="44" height="40" rx="16" fill={`url(#${uid}-face)`} stroke="#0f766e" strokeWidth="1.5" />
    <circle cx="40" cy="14" r="3.2" fill="#34d399" className="tour-avatar-lamp" />
    <rect x="38.6" y="16.5" width="2.8" height="6" rx="1.2" fill="#0f766e" />
    <g className="tour-avatar-eyes">
      <circle cx="31" cy="38" r="4.2" fill="#0f172a" />
      <circle cx="49" cy="38" r="4.2" fill="#0f172a" />
      <circle cx="32.4" cy="36.6" r="1.3" fill="#f8fafc" />
      <circle cx="50.4" cy="36.6" r="1.3" fill="#f8fafc" />
    </g>
    {mood === 'celebrating' ? (
      <path d="M30 48 Q40 58 50 48" fill="none" stroke="#0f172a" strokeWidth="2.6" strokeLinecap="round" />
    ) : (
      <rect x="33" y="48" width="14" height={mood === 'talking' ? 6 : 3.2} rx="1.8" fill="#0f172a" className="tour-avatar-mouth" />
    )}
    <rect x="28" y="62" width="24" height="6" rx="3" fill="#99f6e4" />
  </svg>
  );
};
