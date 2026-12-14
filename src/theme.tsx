import { createContext, useContext, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Moon, Sun } from 'lucide-react';

type Theme = 'light' | 'dark';
const themeKey = 'vowdiff.theme';
const ThemeContext = createContext<{ theme: Theme; toggle: () => void }>({ theme: 'light', toggle: () => {} });

function initialTheme(): Theme {
  try { return localStorage.getItem(themeKey) === 'dark' ? 'dark' : 'light'; }
  catch { return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'; }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState(initialTheme);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    const chromeColor = getComputedStyle(root).getPropertyValue('--paper').trim();
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', chromeColor);
    try { localStorage.setItem(themeKey, theme); } catch { /* The current tab can still switch themes. */ }
  }, [theme]);

  return <ThemeContext.Provider value={{ theme, toggle: () => setTheme(value => value === 'light' ? 'dark' : 'light') }}>
    {children}
  </ThemeContext.Provider>;
}

export function ThemeToggle({ className = 'icon-button' }: { className?: string }) {
  const { theme, toggle } = useContext(ThemeContext);
  const label = theme === 'light' ? '切换到深色主题' : '切换到浅色主题';
  return <button type="button" className={className} aria-label={label} title={label} onClick={toggle}>
    {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
  </button>;
}
