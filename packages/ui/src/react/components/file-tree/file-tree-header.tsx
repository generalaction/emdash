import * as React from 'react';
import { SearchInput, type SearchInputProps } from '../../primitives/search-input';
import * as styles from './file-tree.css';

export type FileTreeDraftKind = 'file' | 'directory';

export interface FileTreeHeaderContext {
  startDraft(kind: FileTreeDraftKind): void;
  collapseAll(): void;
}

export function FileTreeToolbar({
  search,
  actions,
}: {
  search: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className={styles.toolbar}>
      <div className={styles.toolbarSearch}>{search}</div>
      {actions ? <div className={styles.toolbarActions}>{actions}</div> : null}
    </div>
  );
}

export const FileTreeToolbarSearch = React.forwardRef<
  HTMLInputElement,
  Omit<SearchInputProps, 'bare' | 'size'>
>(function FileTreeToolbarSearch(props, ref) {
  return <SearchInput ref={ref} {...props} size="sm" bare />;
});
