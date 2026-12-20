import { lazy, StrictMode, Suspense, useEffect, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import './tokens.css';
import './styles.css';
import './photos/photos.css';
import { App } from './App';
import { AuthGate } from './auth';
import { refreshShell, useShell } from './shellpref';
import { settingsEvents } from './store';

// The new design (WP-S1) and the component gallery load only when asked for: the v1 bundle stays as it was.
const ShellV2 = lazy(() => import('./shell/ShellV2'));
const Gallery = lazy(() => import('./dev/Gallery'));

const hashSub = (f: () => void) => {
  window.addEventListener('hashchange', f);
  return () => window.removeEventListener('hashchange', f);
};
const useGallery = () => useSyncExternalStore(hashSub, () => location.hash.startsWith('#/dev/ui'));

function Root() {
  const shell = useShell();
  const gallery = useGallery();
  useEffect(() => {
    void refreshShell();
    const on = (d: { key: string }) => d.key === 'ui.shell' && void refreshShell();
    settingsEvents.add(on);
    return () => void settingsEvents.delete(on);
  }, []);
  if (gallery)
    return (
      <Suspense fallback={null}>
        <Gallery />
      </Suspense>
    );
  if (shell === 'v2')
    return (
      <Suspense fallback={<div className="boot-blank" />}>
        <ShellV2 />
      </Suspense>
    );
  return <App />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthGate>
      <Root />
    </AuthGate>
  </StrictMode>,
);
