import type { CatalogSkill } from '@emdash/core/primitives/skills/api';
import { CardGridSection } from '@emdash/ui/react/components';
import { Loader2 } from 'lucide-react';
import React, { useCallback } from 'react';
import { SkillCard } from '@core/features/skills/browser/components/SkillCard';
import type { UseSkillsResult } from '@core/features/skills/browser/components/useSkills';
import { useOpenModal } from '@core/manifests/browser/modal-api';

export function uninstallConfirmationDescription(
  displayName: string,
  skill: CatalogSkill | undefined
): string {
  const linked = skill?.agentLinks?.linked;
  const links = linked?.length
    ? ` and remove Emdash-created links in ${linked.join(' and ')}`
    : ' and remove any links Emdash created for it';
  return `This will uninstall "${displayName}"${links}. Existing user folders are left untouched. This action cannot be undone.`;
}

type SkillsListProps = {
  skills: UseSkillsResult;
  onOpenTerminal?: (skillPath: string) => void;
};

export const SkillsList: React.FC<SkillsListProps> = ({ skills, onOpenTerminal }) => {
  const openConfirm = useOpenModal('confirmActionModal');
  const openSkillDetail = useOpenModal('skillDetailModal');

  const handleUninstallRequest = useCallback(
    async (skillId: string): Promise<boolean> => {
      const skill = skills.catalog?.skills.find((candidate) => candidate.id === skillId);
      const displayName = skill?.displayName ?? skillId;
      const outcome = await openConfirm({
        title: 'Uninstall skill?',
        description: uninstallConfirmationDescription(displayName, skill),
        confirmLabel: 'Uninstall',
      });
      if (!outcome.success) return false;
      return skills.uninstall(skillId);
    },
    [openConfirm, skills]
  );

  const handleOpenDetail = useCallback(
    (skill: UseSkillsResult['filteredSkills'][number]) => {
      void openSkillDetail({
        skill,
        onInstall: skills.install,
        onUninstall: handleUninstallRequest,
        onOpenTerminal,
      });
    },
    [handleUninstallRequest, onOpenTerminal, openSkillDetail, skills.install]
  );

  if (skills.isLoading) {
    return (
      <div className="flex min-h-64 items-center justify-center text-foreground">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="flex flex-col text-foreground">
      <div className="flex flex-col gap-8 pt-3 pb-8">
        {skills.installedSkills.length > 0 && (
          <CardGridSection title="Installed">
            {skills.installedSkills.map((skill) => (
              <SkillCard
                key={skill.id}
                skill={skill}
                isInstalled={true}
                onInstall={skills.install}
                onUninstall={handleUninstallRequest}
                onClick={() => handleOpenDetail(skill)}
              />
            ))}
          </CardGridSection>
        )}
        {skills.recommendedSkills.length > 0 && (
          <CardGridSection title="Recommended">
            {skills.recommendedSkills.map((skill) => (
              <SkillCard
                key={skill.id}
                skill={skill}
                isInstalled={false}
                onInstall={skills.install}
                onUninstall={handleUninstallRequest}
                onClick={() => handleOpenDetail(skill)}
              />
            ))}
          </CardGridSection>
        )}
        {(skills.isSearchingSkillSh || skills.skillShSearchSkills.length > 0) && (
          <CardGridSection
            title={skills.isSearchingSkillSh ? 'Searching Skills.sh...' : 'Skills.sh'}
          >
            {skills.skillShSearchSkills.map((skill) => (
              <SkillCard
                key={skill.id}
                skill={skill}
                isInstalled={false}
                onInstall={skills.install}
                onUninstall={handleUninstallRequest}
                onClick={() => handleOpenDetail(skill)}
              />
            ))}
          </CardGridSection>
        )}
      </div>
    </div>
  );
};
