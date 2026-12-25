/**
 * SplitButton — a two-part button composed of a primary action face and a
 * chevron that opens a dropdown listing all available options.
 *
 * Left face: fires onAction with the currently-selected option id.
 * Right chevron: opens a DropdownMenu so the user can change the selection
 * before committing (selecting an item fires onAction immediately).
 *
 * Built on Button + DropdownMenu so Base UI handles portaling, outside-click,
 * Escape, and positioning with no manual listeners required.
 */

import { DropdownMenu } from '@react/primitives/dropdown-menu';
import { cx } from '@styles/utilities/cx';
import { ChevronDownIcon } from 'lucide-react';
import * as React from 'react';
import {
  Button,
  resolveButtonControlVariant,
  type ButtonProps,
  type ButtonVariant,
} from '../button';
// Relative type import: the dts emitter rewrites `@styles/*` type imports to a
// dangling relative path, silently degrading the variant prop types.
import type { ControlVariantProps } from '../../../styles/recipes/control.css';
import * as styles from './split-button.css';
import { controlVariants } from '@styles/recipes/control.css';

export type SplitButtonOptionTone = 'neutral' | 'accept' | 'reject';

export type SplitButtonOption = {
  id: string;
  label: string;
  /** Secondary muted text rendered under the label in the option menu. */
  description?: string;
  /**
   * Visual tone hint rendered as a small color dot before the label.
   * Defaults to 'neutral' when omitted.
   */
  tone?: SplitButtonOptionTone;
};

/**
 * Other div props (and the ref) go to the root, so a Tooltip.Trigger can render a SplitButton.
 * `aria-disabled` goes to both segments: they stay hoverable and focusable but do nothing.
 */
export interface SplitButtonProps extends Omit<React.ComponentPropsWithoutRef<'div'>, 'children'> {
  options: SplitButtonOption[];
  /**
   * Id of the currently selected option shown on the primary face.
   * Falls back to the first option when omitted or not found.
   */
  selectedId?: string;
  onSelectedChange?: (id: string) => void;
  /**
   * Fires with the id of the chosen option.
   * Called on primary-face click (current selection) and — unless
   * `commitOnSelect` is false — on menu item click.
   */
  onAction: (id: string) => void;
  /**
   * Whether picking an option from the menu fires `onAction` immediately.
   * Set to false for select-then-commit flows (e.g. picking a merge strategy)
   * where the menu only changes the pending selection and the primary face
   * commits it. @default true
   */
  commitOnSelect?: boolean;
  disabled?: boolean;
  /** Disables both segments and swaps the face label for `loadingLabel`. */
  loading?: boolean;
  loadingLabel?: string;
  /** Leading node rendered before the face label (e.g. an icon). */
  icon?: React.ReactNode;
  size?: ButtonProps['size'];
  variant?: ButtonVariant;
  tone?: ControlVariantProps['tone'];
  /** Stretch to the container width; the face grows and truncates. */
  fullWidth?: boolean;
  className?: string;
  /**
   * Extra class for the portaled option menu. The menu mounts under <body>,
   * so hosts that scope theming to a subtree (e.g. the ChatComposer contract
   * bridge) must carry the scope class onto it.
   */
  menuClassName?: string;
}

// ── SplitButton ───────────────────────────────────────────────────────────────

export const SplitButton = React.forwardRef<HTMLDivElement, SplitButtonProps>(function SplitButton(
  {
    options,
    selectedId,
    onSelectedChange,
    onAction,
    commitOnSelect = true,
    disabled = false,
    loading = false,
    loadingLabel,
    icon,
    size = 'xs',
    variant = 'primary',
    tone = 'neutral',
    fullWidth = false,
    className,
    menuClassName,
    'aria-disabled': ariaDisabled,
    ...rootProps
  },
  ref
) {
  const selectedOption =
    (selectedId ? options.find((o) => o.id === selectedId) : undefined) ?? options[0];
  const controlVariant = resolveButtonControlVariant({ variant, tone, size });
  const hasFilledSegment =
    variant === 'primary' || variant === 'destructive' || variant === 'secondary';
  const isDisabled = disabled || loading;
  const isInert = ariaDisabled === true || ariaDisabled === 'true';
  const faceLabel = loading ? (loadingLabel ?? selectedOption?.label) : selectedOption?.label;

  const handleMenuSelect = (option: SplitButtonOption) => {
    onSelectedChange?.(option.id);
    if (commitOnSelect) onAction(option.id);
  };

  return (
    <div
      {...rootProps}
      ref={ref}
      className={cx(styles.splitButtonRoot, fullWidth && styles.splitButtonRootFull, className)}
    >
      {/* Primary face — fires the currently selected option */}
      <Button
        variant={variant}
        size={size}
        tone={tone}
        disabled={isDisabled}
        className={cx(styles.splitButtonFace, fullWidth && styles.splitButtonFaceFull)}
        title={selectedOption?.label}
        aria-disabled={ariaDisabled}
        onClick={() => {
          if (selectedOption && !isInert) onAction(selectedOption.id);
        }}
      >
        {icon}
        <span className={styles.splitButtonLabel}>{faceLabel ?? ''}</span>
      </Button>

      {/* Chevron trigger — opens the option menu */}
      <DropdownMenu.Root
        onOpenChange={(open, eventDetails) => {
          if (open && isInert) eventDetails.cancel();
        }}
      >
        <DropdownMenu.Trigger
          disabled={isDisabled}
          aria-label="More options"
          aria-disabled={ariaDisabled}
          className={cx(
            controlVariants({ ...controlVariant, icon: true }),
            styles.splitButtonChevronFace,
            hasFilledSegment && styles.chevronBorderLeft
          )}
        >
          <ChevronDownIcon />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content className={menuClassName} align="end" sideOffset={4}>
          {options.map((option) => (
            <DropdownMenu.Item
              key={option.id}
              title={option.label}
              className={option.description ? styles.splitButtonMenuItemStacked : undefined}
              onClick={() => handleMenuSelect(option)}
            >
              <span className={styles.splitButtonMenuLabel}>{option.label}</span>
              {option.description && (
                <span className={styles.splitButtonMenuDescription}>{option.description}</span>
              )}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    </div>
  );
});
