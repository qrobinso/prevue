import { StrictMode, useState } from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NavigationProvider } from '../../navigation';
import ChannelSearch from './ChannelSearch';

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>open</button>
      {open && <ChannelSearch channels={[]} onSelect={() => {}} onClose={() => setOpen(false)} />}
    </>
  );
}

describe('ChannelSearch', () => {
  it('keeps focus in the search box after opening, so typing works', async () => {
    render(<StrictMode><NavigationProvider><Harness /></NavigationProvider></StrictMode>);
    const button = screen.getByText('open');
    button.focus();
    fireEvent.click(button);
    await new Promise(r => setTimeout(r, 50)); // focus is restored on the next frame
    expect(document.activeElement).toBe(screen.getByPlaceholderText('Channel # or name...'));
  });
});
