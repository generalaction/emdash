import { createVariableThemeContract } from '@styles/variable-theme-contract.css';

// ── Runtime geometry contract ─────────────────────────────────────────────────
// Only the tokens used by PlanList layout (Plan.tsx); the card shell, header
// and height tokens belong to CollapsibleCard.

export type PlanStyleVars = {
  padX: number;
  padY: number;
  iconBox: number;
  entryMinH: number;
  iconGap: number;
  entryGap: number;
};

export const planVars = createVariableThemeContract<PlanStyleVars>({
  padX: null,
  padY: null,
  iconBox: null,
  entryMinH: null,
  iconGap: null,
  entryGap: null,
});
