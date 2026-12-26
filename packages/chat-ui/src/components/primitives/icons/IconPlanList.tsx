import { STROKE_ICON_PROPS } from './shared';

/** Plan list: compact checklist icon used in collapsible card headers. */
export function IconPlanList() {
  return (
    <svg {...STROKE_ICON_PROPS}>
      <path d="M13 5h8" />
      <path d="M13 12h8" />
      <path d="M13 19h8" />
      <path d="m3 17 2 2 4-4" />
      <path d="m3 7 2 2 4-4" />
    </svg>
  );
}
