import React from 'react';

interface IntegrationRowProps {
  logoSrc?: string;
  name: string;
  middle?: React.ReactNode;
  rightExtra?: React.ReactNode;
}

const ICON_WRAPPER =
  'flex h-6 w-6 items-center justify-center rounded-md bg-muted/40 text-muted-foreground';

/** Logo wrapper without background - logos render directly. */
const LOGO_WRAPPER = 'flex h-6 w-6 items-center justify-center';

const IntegrationRow: React.FC<IntegrationRowProps> = ({ logoSrc, name, middle, rightExtra }) => {
  const avatar = (
    <span className={logoSrc ? LOGO_WRAPPER : ICON_WRAPPER}>
      {logoSrc ? <img src={logoSrc} alt="" className="h-5 w-5 object-contain" /> : null}
    </span>
  );

  return (
    <div className="group relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-lg px-3 py-2 transition-colors hover:bg-muted/40">
      <div className="flex items-center gap-3">
        {avatar}
        <span className="text-sm font-medium text-foreground">{name}</span>
      </div>

      <div className="flex items-center justify-end gap-2 text-sm text-muted-foreground">
        <div className="min-w-0">{middle}</div>
        {rightExtra}
      </div>
    </div>
  );
};

export default IntegrationRow;
