import { Alert } from '@emdash/ui/react/primitives';

export function SkillsInfoBox() {
  return (
    <Alert.Root status="info" icon={null}>
      <Alert.Description>
        Skills from the{' '}
        <a
          href="https://github.com/openai/skills"
          target="_blank"
          rel="noopener noreferrer"
          className="decoration-muted-foreground/40 font-medium text-foreground underline underline-offset-2 hover:decoration-foreground"
        >
          OpenAI
        </a>{' '}
        and{' '}
        <a
          href="https://github.com/anthropics/skills"
          target="_blank"
          rel="noopener noreferrer"
          className="decoration-muted-foreground/40 font-medium text-foreground underline underline-offset-2 hover:decoration-foreground"
        >
          Anthropic
        </a>{' '}
        catalogs. An installed skill is linked into ~/.claude/skills for Claude Code and into
        ~/.agents/skills for Codex, Gemini CLI, OpenCode, GitHub Copilot CLI, Goose, Kilo Code and
        other agents that read ~/.agents/skills. Skills follow the open{' '}
        <a
          href="https://agentskills.io"
          target="_blank"
          rel="noopener noreferrer"
          className="decoration-muted-foreground/40 font-medium text-foreground underline underline-offset-2 hover:decoration-foreground"
        >
          Agent Skills
        </a>{' '}
        standard. If you want to use skills from another library, feel free to let us know through
        the feedback modal.
      </Alert.Description>
    </Alert.Root>
  );
}
