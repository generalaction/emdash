import { Combobox as ComboboxPrimitive } from '@base-ui/react';
import { InputGroup } from '@react/primitives/input-group';
import { ScrollContainer } from '@react/primitives/scroll-container';
import { cx } from '@styles/utilities/cx';
import { CheckIcon, XIcon } from 'lucide-react';
import * as React from 'react';
import * as styles from './combobox.css';
import { svgDefaultSize } from '@styles/effects/svg-helpers.css';

const ComboboxRoot = ComboboxPrimitive.Root;

function ComboboxValue({ ...props }: ComboboxPrimitive.Value.Props) {
  return <ComboboxPrimitive.Value data-slot="combobox-value" {...props} />;
}

function ComboboxTrigger({ className, ...props }: ComboboxPrimitive.Trigger.Props) {
  return (
    <ComboboxPrimitive.Trigger
      data-slot="combobox-trigger"
      className={cx(svgDefaultSize, className)}
      {...props}
    />
  );
}

function ComboboxClear({ ...props }: ComboboxPrimitive.Clear.Props) {
  return (
    <ComboboxPrimitive.Clear data-slot="combobox-clear" render={<InputGroup.Button />} {...props}>
      <XIcon style={{ pointerEvents: 'none' }} />
    </ComboboxPrimitive.Clear>
  );
}

function ComboboxInput({
  className,
  children,
  disabled = false,
  showTrigger = true,
  showClear = false,
  leftAddon,
  rightAddon,
  inputRef,
  variant = 'embedded',
  ...props
}: ComboboxPrimitive.Input.Props & {
  showTrigger?: boolean;
  showClear?: boolean;
  leftAddon?: React.ReactNode;
  rightAddon?: React.ReactNode;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  variant?: React.ComponentProps<typeof InputGroup.Root>['variant'];
}) {
  return (
    <InputGroup.Root
      variant={variant}
      className={typeof className === 'string' ? className : undefined}
    >
      {leftAddon && <InputGroup.Addon align="inline-start">{leftAddon}</InputGroup.Addon>}
      <ComboboxPrimitive.Input
        render={<InputGroup.Input ref={inputRef} disabled={disabled} />}
        {...props}
      />
      <InputGroup.Addon align="inline-end">
        {rightAddon}
        {showTrigger && (
          <InputGroup.Button
            render={<ComboboxTrigger />}
            data-slot="input-group-button"
            className={styles.triggerButtonHideIfClear}
            disabled={disabled}
          />
        )}
        {showClear && <ComboboxClear disabled={disabled} />}
      </InputGroup.Addon>
      {children}
    </InputGroup.Root>
  );
}

function ComboboxContent({
  className,
  side = 'bottom',
  sideOffset = 6,
  align = 'start',
  alignOffset = 0,
  width = 'trigger',
  anchor,
  collisionAvoidance,
  finalFocus = false,
  ...props
}: ComboboxPrimitive.Popup.Props &
  Pick<
    ComboboxPrimitive.Positioner.Props,
    'side' | 'align' | 'sideOffset' | 'alignOffset' | 'anchor' | 'collisionAvoidance'
  > & {
    width?: 'trigger' | 'content' | 'content-at-least-trigger';
  }) {
  return (
    <ComboboxPrimitive.Portal>
      <ComboboxPrimitive.Positioner
        side={side}
        sideOffset={sideOffset}
        align={align}
        alignOffset={alignOffset}
        anchor={anchor}
        collisionAvoidance={collisionAvoidance}
        className={styles.positioner}
      >
        <ComboboxPrimitive.Popup
          data-slot="combobox-content"
          data-width={width}
          finalFocus={finalFocus}
          className={cx('surface-elevated', styles.comboboxContent, className)}
          {...props}
        />
      </ComboboxPrimitive.Positioner>
    </ComboboxPrimitive.Portal>
  );
}

function ComboboxList({
  className,
  scrollChaining = false,
  ...props
}: ComboboxPrimitive.List.Props & { scrollChaining?: boolean }) {
  return (
    <ScrollContainer
      maxHeight="min(18rem, calc(var(--available-height) - 2.25rem))"
      padding={2}
      viewportClassName={scrollChaining ? undefined : styles.comboboxListViewport}
    >
      <ComboboxPrimitive.List
        data-slot="combobox-list"
        className={cx(styles.comboboxList, className)}
        {...props}
      />
    </ScrollContainer>
  );
}

function ComboboxItem({
  className,
  children,
  showCheck = true,
  hoverableWhenDisabled = false,
  ...props
}: ComboboxPrimitive.Item.Props & {
  showCheck?: boolean;
  /** Keep a disabled item pointer-accessible for hover-only secondary UI. */
  hoverableWhenDisabled?: boolean;
}) {
  return (
    <ComboboxPrimitive.Item
      data-slot="combobox-item"
      data-hoverable-when-disabled={hoverableWhenDisabled || undefined}
      className={cx(styles.comboboxItem, className)}
      {...props}
    >
      {children}
      <ComboboxPrimitive.ItemIndicator render={<span className={styles.comboboxItemIndicator} />}>
        {showCheck && (
          <CheckIcon style={{ pointerEvents: 'none' }} absoluteStrokeWidth strokeWidth={3} />
        )}
      </ComboboxPrimitive.ItemIndicator>
    </ComboboxPrimitive.Item>
  );
}

function ComboboxGroup({ ...props }: ComboboxPrimitive.Group.Props) {
  return <ComboboxPrimitive.Group data-slot="combobox-group" {...props} />;
}

function ComboboxLabel({ className, ...props }: ComboboxPrimitive.GroupLabel.Props) {
  return (
    <ComboboxPrimitive.GroupLabel
      data-slot="combobox-label"
      className={cx(styles.comboboxLabel, className)}
      {...props}
    />
  );
}

function ComboboxCollection({ ...props }: ComboboxPrimitive.Collection.Props) {
  return <ComboboxPrimitive.Collection data-slot="combobox-collection" {...props} />;
}

function ComboboxEmpty({ className, ...props }: ComboboxPrimitive.Empty.Props) {
  return (
    <ComboboxPrimitive.Empty
      data-slot="combobox-empty"
      className={cx(styles.comboboxEmpty, className)}
      {...props}
    />
  );
}

function ComboboxSeparator({ className, ...props }: ComboboxPrimitive.Separator.Props) {
  return (
    <ComboboxPrimitive.Separator
      data-slot="combobox-separator"
      className={cx(styles.comboboxSeparator, className)}
      {...props}
    />
  );
}

export const Combobox = {
  Root: ComboboxRoot,
  Value: ComboboxValue,
  Trigger: ComboboxTrigger,
  Input: ComboboxInput,
  Content: ComboboxContent,
  List: ComboboxList,
  Item: ComboboxItem,
  Group: ComboboxGroup,
  Label: ComboboxLabel,
  Collection: ComboboxCollection,
  Empty: ComboboxEmpty,
  Separator: ComboboxSeparator,
};
