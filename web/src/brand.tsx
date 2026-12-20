// Agentic Filesystem's mark: two cards dropping into a tray, with a spark for the agent.
export function AppMark({ size = 26, flat }: { size?: number; flat?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className="app-mark">
      {!flat && <rect x="0.5" y="0.5" width="31" height="31" rx="8.5" fill="var(--mark-bg)" />}
      <rect x="7.3" y="7.6" width="8" height="11" rx="1.9" transform="rotate(-13 11.3 13.1)" fill="var(--mark-card-2)" />
      <rect x="14.2" y="5.6" width="8" height="11" rx="1.9" transform="rotate(9 18.2 11.1)" fill="var(--mark-card-1)" />
      <path d="M5.6 17.6h20.8v5.2a3.6 3.6 0 0 1-3.6 3.6H9.2a3.6 3.6 0 0 1-3.6-3.6z" fill="var(--mark-tray)" />
      <path d="M11.8 21.4h8.4" stroke="var(--mark-bg)" strokeWidth="1.6" strokeLinecap="round" opacity=".55" />
      <path d="M25.6 3.6l.95 2.15 2.15.95-2.15.95-.95 2.15-.95-2.15-2.15-.95 2.15-.95z" fill="var(--mark-spark)" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="wordmark">
      <span className="wm-top">Agentic</span>
      <span className="wm-main">Filesystem</span>
    </span>
  );
}
