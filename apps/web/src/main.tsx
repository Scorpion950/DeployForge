import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './index.css';

try {
  if (window.localStorage.getItem('df.sidebarCollapsed') === 'true') {
    document.documentElement.dataset.sidebarCollapsed = 'true';
  }
} catch {
  // Ignore storage restrictions
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
