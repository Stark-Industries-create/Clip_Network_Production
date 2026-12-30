import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { LimitReached } from './PlanLimit';

const auth = vi.hoisted(() => ({ checkoutAvailable: false, workspace: { planTier: 'FREE', limitsRestricted: false } }));
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => auth }));

describe('limit action', () => {
  it('switches between an invitation, checkout and billing recovery', () => {
    const html = () => renderToStaticMarkup(<LimitReached what="clips" videoPath="/dashboard" />);
    expect(html()).toContain('Copy invite link');
    expect(html()).toContain('Monthly limits reset');
    auth.checkoutAvailable = true;
    expect(html()).toContain('Get Starter');
    auth.checkoutAvailable = false;
    auth.workspace.limitsRestricted = true;
    expect(html()).toContain('Open billing');
  });
});
