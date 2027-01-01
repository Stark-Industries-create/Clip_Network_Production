import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReadyClip, WorkspaceOffer } from './WorkspaceOffer';

vi.mock('@/components/providers/AuthProvider', () => ({
  useAuth: () => ({ token: 'fixture', workspaceRole: 'OWNER', workspace: { id: 'w', planTier: 'STARTER' } }),
}));
vi.mock('@/components/clips/useClipActions', () => ({
  useClipActions: () => ({ busyIds: new Set(), playing: null }),
}));

describe('dashboard recovery', () => {
  it('does not render an offer in a paid workspace', () => {
    expect(renderToStaticMarkup(<WorkspaceOffer recoveryOnly />)).toBe('');
  });
  it('shows the title, preview and download without preloading media or opening checkout', () => {
    const html = renderToStaticMarkup(<ReadyClip token="fixture" clip={{id:'clip',title:'Best <moment>'}}
      clicked={vi.fn()} dismiss={vi.fn()} />);
    expect(html).toContain('Best &lt;moment&gt;');
    expect(html).toContain('Play clip');
    expect(html).toContain('Download');
    expect(html).toContain('/clips/clip');
    expect(html).not.toMatch(/<video|checkout|Upgrade|fixture/);
  });
});
