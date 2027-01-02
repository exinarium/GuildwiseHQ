import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Logo } from '../Logo.tsx';

/**
 * The first-run frame: the logo on top and one centred column; no sidebar, no tab bar, no tour. The logo leads Home,
 * so the setup can be left at any step.
 */
export function SetupFrame({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-dvh bg-canvas pt-[var(--safe-top,0px)] pb-[max(1.5rem,var(--safe-bottom,0px))]">
      <header className="flex h-14 items-center px-4 sm:px-6">
        <Link to="/" aria-label="Home" className="inline-flex rounded focus-visible:outline-2">
          <Logo height={24} />
        </Link>
      </header>
      <main id="main" className="mx-auto w-full max-w-2xl px-4 pt-4 sm:pt-10">
        {children}
      </main>
    </div>
  );
}
