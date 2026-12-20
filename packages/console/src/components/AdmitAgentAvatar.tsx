import React from 'react';
import type { AvatarMood } from '../views/tour-model.js';

/** The Factory Manager as a finished illustrated character. Mood only switches CSS classes, so reduced motion leaves it still. */
export const AdmitAgentAvatar: React.FC<{ mood: AvatarMood; size?: number }> = ({ mood, size = 72 }) => {
  const uid = React.useId().replace(/:/g, '');
  const talking = mood === 'talking';
  const celebrating = mood === 'celebrating';
  return (
    <svg
      role="img"
      aria-label="The Factory Manager"
      data-testid="tour-avatar"
      data-mood={mood}
      width={size}
      height={Math.round(size * 1.18)}
      viewBox="0 0 160 190"
      className={`tour-avatar tour-avatar-${mood} shrink-0`}
    >
      <defs>
        <linearGradient id={`${uid}-stage`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#134e4a" />
          <stop offset="100%" stopColor="#042f2e" />
        </linearGradient>
        <linearGradient id={`${uid}-jacket`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#1e3a5f" />
          <stop offset="100%" stopColor="#0f2744" />
        </linearGradient>
        <linearGradient id={`${uid}-skin`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#f6d7c3" />
          <stop offset="100%" stopColor="#e8b89a" />
        </linearGradient>
        <linearGradient id={`${uid}-hair`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#3f2a1d" />
          <stop offset="100%" stopColor="#1c120c" />
        </linearGradient>
        <radialGradient id={`${uid}-glow`} cx="50%" cy="35%" r="60%">
          <stop offset="0%" stopColor="#5eead4" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#5eead4" stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="80" cy="176" rx="46" ry="8" fill="#022c22" opacity="0.35" />
      <circle cx="80" cy="92" r="78" fill={`url(#${uid}-stage)`} />
      <circle cx="80" cy="78" r="70" fill={`url(#${uid}-glow)`} />
      <path d="M28 168 C34 132 52 122 80 122 C108 122 126 132 132 168 Z" fill={`url(#${uid}-jacket)`} />
      <path d="M62 124 L80 148 L98 124 L92 122 L80 136 L68 122 Z" fill="#f8fafc" />
      <path d="M74 136 L80 168 L86 136 Z" fill="#0f766e" />
      <circle cx="80" cy="128" r="3.2" fill="#5eead4" />
      <rect x="70" y="108" width="20" height="18" rx="8" fill={`url(#${uid}-skin)`} />
      <ellipse cx="80" cy="78" rx="34" ry="38" fill={`url(#${uid}-skin)`} />
      <path d="M46 78 C46 42 58 28 80 28 C104 28 116 44 114 78 C108 58 98 50 80 50 C62 50 52 60 46 78 Z" fill={`url(#${uid}-hair)`} />
      <path d="M48 70 C44 86 46 96 50 100" fill="none" stroke="#1c120c" strokeWidth="7" strokeLinecap="round" />
      <path d="M112 70 C116 86 114 96 110 100" fill="none" stroke="#1c120c" strokeWidth="7" strokeLinecap="round" />
      <ellipse cx="58" cy="86" rx="5" ry="7" fill="#e8b89a" />
      <ellipse cx="102" cy="86" rx="5" ry="7" fill="#e8b89a" />
      <g className="tour-avatar-eyes">
        <ellipse cx="66" cy="80" rx="6.2" ry={celebrating ? 3.2 : 7} fill="#1e293b" />
        <ellipse cx="94" cy="80" rx="6.2" ry={celebrating ? 3.2 : 7} fill="#1e293b" />
        <circle cx="68.2" cy="77.6" r="1.8" fill="#f8fafc" />
        <circle cx="96.2" cy="77.6" r="1.8" fill="#f8fafc" />
      </g>
      <path d="M58 70 Q66 66 74 70" fill="none" stroke="#3f2a1d" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M86 70 Q94 66 102 70" fill="none" stroke="#3f2a1d" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M80 84 Q78 92 80 94 Q82 92 80 84" fill="#d4a088" />
      {celebrating ? (
        <path d="M66 104 Q80 118 94 104" fill="none" stroke="#9a3412" strokeWidth="3" strokeLinecap="round" />
      ) : talking ? (
        <ellipse cx="80" cy="106" rx="8" ry="6" fill="#9a3412" className="tour-avatar-mouth" />
      ) : (
        <path d="M68 104 Q80 112 92 104" fill="none" stroke="#9a3412" strokeWidth="2.8" strokeLinecap="round" className="tour-avatar-mouth" />
      )}
      <rect x="108" y="132" width="22" height="14" rx="3" fill="#ecfdf5" stroke="#0f766e" strokeWidth="1.2" />
      <text x="119" y="142" textAnchor="middle" fontSize="7" fontFamily="ui-sans-serif, system-ui, sans-serif" fontWeight="700" fill="#115e59">FM</text>
    </svg>
  );
};
