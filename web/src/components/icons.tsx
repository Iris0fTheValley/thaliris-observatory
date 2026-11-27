// Minimal stroke icon set (24px grid, 1.75 stroke), drawn for this app.
import type { SVGProps } from 'react';

type P = SVGProps<SVGSVGElement>;
const S = ({ children, ...p }: P & { children: React.ReactNode }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>
    {children}
  </svg>
);

export const IconRadar = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="12" r="5" />
    <path d="M12 12l6-6" />
    <circle cx="12" cy="12" r="1" fill="currentColor" />
  </S>
);
export const IconRestart = (p: P) => (
  <S {...p}>
    <path d="M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5" />
  </S>
);
export const IconSessions = (p: P) => (
  <S {...p}>
    <rect x="3" y="4" width="18" height="5" rx="1.5" />
    <path d="M7 9v4h5M7 13v4h5" />
    <rect x="12" y="11" width="9" height="4" rx="1.2" />
    <rect x="12" y="15.5" width="9" height="4" rx="1.2" />
  </S>
);
export const IconDispatch = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="4.5" r="2" />
    <circle cx="5" cy="19" r="2" />
    <circle cx="12" cy="19" r="2" />
    <circle cx="19" cy="19" r="2" />
    <path d="M12 6.5V12M12 12H5v5M12 12v5M12 12h7v5" />
  </S>
);
export const IconFlow = (p: P) => (
  <S {...p}>
    <path d="M3 6c6 0 6 6 12 6h6M3 18c6 0 6-6 12-6" />
    <path d="M18 9l3 3-3 3" />
  </S>
);
export const IconCoins = (p: P) => (
  <S {...p}>
    <ellipse cx="9" cy="7" rx="6" ry="2.5" />
    <path d="M3 7v5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V7" />
    <path d="M9 17c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5v-5c0-1.2-1.9-2.2-4.5-2.4" />
  </S>
);
export const IconGauge = (p: P) => (
  <S {...p}>
    <path d="M4 17a8 8 0 1 1 16 0" />
    <path d="M12 17l4-5" />
    <path d="M4 17h16" />
  </S>
);
export const IconWrench = (p: P) => (
  <S {...p}>
    <path d="M14.5 5.5a4 4 0 0 0-5 5L4 16l4 4 5.5-5.5a4 4 0 0 0 5-5l-2.5 2.5-2.5-.5-.5-2.5z" />
  </S>
);
export const IconPlay = (p: P) => (
  <S {...p}>
    <path d="M7 5l12 7-12 7z" />
  </S>
);
export const IconStop = (p: P) => (
  <S {...p}>
    <rect x="6" y="6" width="12" height="12" rx="1.5" />
  </S>
);
export const IconPulse = (p: P) => (
  <S {...p}>
    <path d="M3 12h4l2-5 4 10 2-5h6" />
  </S>
);
export const IconSun = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </S>
);
export const IconMoon = (p: P) => (
  <S {...p}>
    <path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" />
  </S>
);
export const IconMonitor = (p: P) => (
  <S {...p}>
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M8 20h8M12 16v4" />
  </S>
);
export const IconEyeOff = (p: P) => (
  <S {...p}>
    <path d="M3 3l18 18M10.6 6.1A9.8 9.8 0 0 1 12 6c5 0 9 6 9 6a15 15 0 0 1-2.6 3.2M6.4 7.6C4.2 9.2 3 12 3 12s4 6 9 6a8.8 8.8 0 0 0 3.7-.8" />
    <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
  </S>
);
export const IconEye = (p: P) => (
  <S {...p}>
    <path d="M3 12s4-6 9-6 9 6 9 6-4 6-9 6-9-6-9-6z" />
    <circle cx="12" cy="12" r="2.5" />
  </S>
);
export const IconSearch = (p: P) => (
  <S {...p}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="M16 16l4.5 4.5" />
  </S>
);
export const IconChevron = (p: P) => (
  <S {...p}>
    <path d="M9 6l6 6-6 6" />
  </S>
);
export const IconUser = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="8" r="3.5" />
    <path d="M5 20c1-3.5 3.8-5 7-5s6 1.5 7 5" />
  </S>
);
export const IconBot = (p: P) => (
  <S {...p}>
    <rect x="4" y="8" width="16" height="11" rx="3" />
    <path d="M12 4v4M9 13h.01M15 13h.01" />
  </S>
);
export const IconBrain = (p: P) => (
  <S {...p}>
    <path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 3 3V4zM15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-3 3V4z" />
  </S>
);
export const IconTerminal = (p: P) => (
  <S {...p}>
    <path d="M5 8l4 4-4 4M12 16h7" />
  </S>
);
export const IconReturn = (p: P) => (
  <S {...p}>
    <path d="M9 14l-4-4 4-4" />
    <path d="M5 10h9a5 5 0 0 1 5 5v3" />
  </S>
);
export const IconBranch = (p: P) => (
  <S {...p}>
    <circle cx="6" cy="5" r="2" />
    <circle cx="6" cy="19" r="2" />
    <circle cx="18" cy="9" r="2" />
    <path d="M6 7v10M18 11c0 4-6 3-11.5 6" />
  </S>
);
export const IconAlert = (p: P) => (
  <S {...p}>
    <path d="M12 3l9.5 17h-19z" />
    <path d="M12 10v4M12 17h.01" />
  </S>
);
export const IconCheck = (p: P) => (
  <S {...p}>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </S>
);
export const IconX = (p: P) => (
  <S {...p}>
    <path d="M6 6l12 12M18 6L6 18" />
  </S>
);
export const IconInfo = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5M12 8h.01" />
  </S>
);
export const IconCompress = (p: P) => (
  <S {...p}>
    <path d="M4 9h16M4 15h16M12 3v4l-2-2M12 7l2-2M12 21v-4l-2 2M12 17l2 2" />
  </S>
);
export const IconGear = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="12" r="3" />
    <path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" />
  </S>
);
export const IconMenu = (p: P) => (
  <S {...p}>
    <path d="M4 7h16M4 12h16M4 17h16" />
  </S>
);
export const IconPanel = (p: P) => (
  <S {...p}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></S>
);
export const IconFolder = (p: P) => (
  <S {...p}><path d="M3 7V5h6l2 2h10v12H3z" /></S>
);
export const IconSend = (p: P) => (
  <S {...p}><path d="m3 11 18-8-7 18-3-8zM11 13l10-10" /></S>
);
export const IconExternal = (p: P) => (
  <S {...p}>
    <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
  </S>
);
export const IconDatabase = (p: P) => (
  <S {...p}>
    <ellipse cx="12" cy="5.5" rx="7.5" ry="2.5" />
    <path d="M4.5 5.5v13c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5v-13M4.5 12c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5" />
  </S>
);
export const IconArrowDown = (p: P) => (
  <S {...p}>
    <path d="M12 5v14M6 13l6 6 6-6" />
  </S>
);
