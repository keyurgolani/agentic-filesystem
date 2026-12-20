// The Settings sections (Lagoon 2: one navigation, in the sidebar). Shared by the sidebar and the Settings page, so the
// sidebar doesn't load the page's chunk. The app speaks in plain second person here; Claude speaks only in clay.
export const SETTINGS_SECTIONS: { key: string; title: string; icon: string; lead: string }[] = [
  { key: 'general', title: 'General', icon: 'sliders', lead: 'How the app looks and behaves in this browser.' },
  { key: 'places', title: 'Places', icon: 'drive', lead: 'The disks and folders the app shows, and which of them plans may change.' },
  {
    key: 'connections',
    title: 'Connections',
    icon: 'plug',
    lead: 'Apps on this machine or your network the app works with, and cloud services you added. None is required. Some make changes more careful, others add skills. Keys are stored write-only and never reach Claude.',
  },
  {
    key: 'ai',
    title: 'AI & Tools',
    icon: 'cpu',
    lead: 'What the app can understand, and what does the work. Each capability has choices: built in, a service on your network, or a cloud service. Nothing leaves this machine unless you choose a cloud service for that one capability. Downloads come only from sources pinned in the app, and every file is checked before it’s used.',
  },
  { key: 'assistant', title: 'Claude', icon: 'spark', lead: 'How Claude is connected, what it may see, who applies the changes you approve, and what it has learned from your answers.' },
  { key: 'security', title: 'Security', icon: 'lock', lead: 'Your password and sessions, and what the app never reads.' },
  { key: 'about', title: 'About', icon: 'info', lead: 'The version, its health checks and the licences.' },
];
