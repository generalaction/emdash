import { Button } from '@emdash/ui/react/primitives';
import { motion, type Variants } from 'framer-motion';
import { useEffect, useRef, useState } from 'react';
import IconLight from '@/assets/images/emdash/icon-light.png';
import YTBanner from '@/assets/images/ytbanner.webp';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { confirmCommand } from '@core/features/workbench/contributions/commands';
import { detectPlatformContext, resolveEffectiveChord } from '@core/primitives/keybindings/api';
import { useChordKeydown } from '@core/primitives/keybindings/browser';
import { BoundShortcut } from '@core/primitives/keybindings/browser/shortcut';
import { modalStore } from '@core/primitives/modals/react/modal-store';
import { useTheme } from '@core/primitives/theme/browser';

const SHORTCUT_PRESS_DURATION_MS = 120;

interface WelcomeScreenProps {
  onGetStarted: () => void;
}

export function WelcomeScreen({ onGetStarted }: WelcomeScreenProps) {
  const { effectiveTheme } = useTheme();
  const { value: keyboard } = useAppSettingsKey('keyboard');
  const confirmHotkey = confirmCommand.keybinding
    ? resolveEffectiveChord(confirmCommand.keybinding, keyboard ?? {}, detectPlatformContext())
    : null;
  const [isShortcutPressed, setIsShortcutPressed] = useState(false);
  const shortcutPressTimeoutRef = useRef<number | null>(null);

  const handleGetStarted = () => {
    if (shortcutPressTimeoutRef.current !== null) {
      window.clearTimeout(shortcutPressTimeoutRef.current);
      shortcutPressTimeoutRef.current = null;
    }

    setIsShortcutPressed(false);
    onGetStarted();
  };

  const handleConfirmKeyDown = (event: KeyboardEvent) => {
    // An open modal owns the keyboard, even when it has nothing to confirm.
    if (modalStore.topEntry) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    // Still holding the chord that confirmed a modal must not also start shipping.
    if (event.repeat || shortcutPressTimeoutRef.current !== null) return;

    setIsShortcutPressed(true);
    shortcutPressTimeoutRef.current = window.setTimeout(() => {
      handleGetStarted();
    }, SHORTCUT_PRESS_DURATION_MS);
  };
  useChordKeydown(confirmHotkey ?? 'Mod+Enter', handleConfirmKeyDown, {
    capture: true,
    enabled: confirmHotkey !== null,
  });

  useEffect(() => {
    return () => {
      if (shortcutPressTimeoutRef.current !== null)
        window.clearTimeout(shortcutPressTimeoutRef.current);
    };
  }, []);

  const containerVariants: Variants = {
    hidden: { opacity: 0 },
    visible: {
      opacity: 1,
      transition: {
        staggerChildren: 0.3,
        delayChildren: 0.7,
      },
    },
  };

  const itemVariants: Variants = {
    hidden: { opacity: 0, y: 20 },
    visible: {
      opacity: 1,
      y: 0,
      transition: {
        duration: 0.9,
        ease: [0.25, 0.1, 0.25, 1],
      },
    },
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background">
      <div className="absolute right-0 bottom-0 left-0 h-3/5">
        <div
          className="absolute inset-0 opacity-40"
          style={{
            backgroundImage: `url(${YTBanner})`,
            backgroundSize: 'cover',
            backgroundPosition: 'center top',
            maskImage:
              'linear-gradient(to bottom, transparent 0%, transparent 30%, rgba(0,0,0,0.4) 60%, rgba(0,0,0,0.8) 100%)',
            WebkitMaskImage:
              'linear-gradient(to bottom, transparent 0%, transparent 30%, rgba(0,0,0,0.4) 60%, rgba(0,0,0,0.8) 100%)',
          }}
        />
      </div>

      <motion.div
        className="relative z-10 flex flex-col items-center justify-center space-y-4 p-8"
        variants={containerVariants}
        initial="hidden"
        animate="visible"
      >
        <motion.div
          className="rounded-md border border-border/40 bg-white p-1.5 shadow-lg ring-1 shadow-black/5 ring-black/5"
          variants={itemVariants}
        >
          <img src={IconLight} alt="Emdash" className="h-12 w-12 rounded-sm" />
        </motion.div>

        <motion.h1
          className="text-lg font-semibold tracking-tight text-foreground"
          variants={itemVariants}
        >
          Welcome.
        </motion.h1>

        <motion.div
          variants={itemVariants}
          whileHover={{ scale: 1.02 }}
          whileTap={{ scale: 0.97 }}
          transition={{ duration: 0.1, ease: 'easeInOut' }}
        >
          <div
            className={`transition-transform duration-100 ease-in-out ${
              isShortcutPressed ? 'scale-[0.97]' : ''
            }`}
          >
            <Button
              variant="primary"
              onClick={handleGetStarted}
              size="sm"
              className={
                effectiveTheme === 'emdark' ? 'bg-gray-200 text-gray-900 hover:bg-gray-300' : ''
              }
            >
              <span className="flex items-center gap-2">
                Start shipping
                <BoundShortcut command="app.confirm" variant="keycaps" />
              </span>
            </Button>
          </div>
        </motion.div>
      </motion.div>
    </div>
  );
}
