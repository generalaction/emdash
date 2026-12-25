import { sshConnectionIdOf, type HostRef } from '@emdash/core/primitives/host/api';
import { PageLayout } from '@emdash/ui/react/patterns';
import { toast } from '@emdash/ui/react/primitives';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { SkillsList } from '@core/features/skills/browser/components/SkillsList';
import { SkillsToolbar } from '@core/features/skills/browser/components/SkillsToolbar';
import { useSkills } from '@core/features/skills/browser/components/useSkills';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { getHostClient } from '@core/primitives/desktop-host/browser/host-client';

type SkillsPanelProps = {
  host: HostRef;
  header?: { title: string; description: string };
};

export function SkillsPanel({ host, header }: SkillsPanelProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const skills = useSkills({ host, searchQuery });
  const openCreateSkillModal = useOpenModal('createSkillModal');
  const sshConnectionId = sshConnectionIdOf(host);

  const { data: platform } = useQuery({
    queryKey: ['app', 'platform'],
    queryFn: async () => (await getHostClient()).getPlatform(),
    staleTime: Infinity,
  });
  // The system terminal can only open an SSH session on macOS.
  const canOpenTerminal = sshConnectionId === undefined || platform === 'darwin';

  const handleOpenTerminal = useCallback(
    async (skillPath: string) => {
      try {
        const client = await getHostClient();
        const result = await client.openIn({
          app: 'terminal',
          path: skillPath,
          isRemote: sshConnectionId !== undefined,
          sshConnectionId,
        });
        if (!result.success) throw new Error(result.error);
      } catch (error) {
        toast.error('Could not open the skill folder', {
          description: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [sshConnectionId]
  );

  const toolbar = (
    <SkillsToolbar
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      onRefresh={skills.refresh}
      isRefreshing={skills.isRefreshing}
      onCreateSkill={() => void openCreateSkillModal({ host })}
    />
  );

  return (
    <div className="flex flex-col text-foreground">
      {header ? (
        <PageLayout.Header
          sticky
          title={header.title}
          description={header.description}
          actions={toolbar}
        />
      ) : (
        toolbar
      )}
      <SkillsList
        skills={skills}
        onOpenTerminal={canOpenTerminal ? (path) => void handleOpenTerminal(path) : undefined}
      />
    </div>
  );
}
