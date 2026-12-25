import React, { useEffect, useState } from 'react';
import { useSettingsSearch } from '@core/features/settings/browser/search/settings-search-context';
import { AgentsPanel } from '@core/features/settings/contributions/browser/agents-page/AgentsPanel';

export function AgentsSettingsPage() {
  const { query: settingsSearchQuery } = useSettingsSearch();
  // Settings search seeds this filter, but edits here must never flow back: the
  // global query drives sidebar filtering and tab switching.
  const [searchQuery, setSearchQuery] = useState(settingsSearchQuery);
  useEffect(() => {
    setSearchQuery(settingsSearchQuery);
  }, [settingsSearchQuery]);

  return (
    <AgentsPanel
      header={{ title: 'Agents', description: 'Manage agents and model configurations.' }}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
    />
  );
}
