/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DirectorySelector } from './directory-selector';

afterEach(cleanup);

it('Enter during IME composition does not create the folder', () => {
  const onCreateFolder = vi.fn();
  render(
    <DirectorySelector
      path="/home"
      listing={{ status: 'ready', entries: [] }}
      canGoBack={false}
      canGoForward={false}
      onBack={() => {}}
      onForward={() => {}}
      onNavigate={() => {}}
      onSelect={() => {}}
      onCreateFolder={onCreateFolder}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'New Folder' }));
  const input = screen.getByRole('textbox', { name: 'New folder name' });
  fireEvent.change(input, { target: { value: '継続' } });

  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
  expect(onCreateFolder).not.toHaveBeenCalled();

  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onCreateFolder).toHaveBeenCalledExactlyOnceWith('/home', '継続');
});
