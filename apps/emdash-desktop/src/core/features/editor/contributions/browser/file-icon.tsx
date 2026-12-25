import { resolveFileIconClass } from '@emdash/shared/util';
import { File, FileImage } from 'lucide-react';

const IMAGE_ICON_META: Record<string, { label: string; className: string }> = {
  png: { label: 'PNG', className: 'text-sky-500' },
  jpg: { label: 'JPG', className: 'text-emerald-500' },
  jpeg: { label: 'JPG', className: 'text-emerald-500' },
  gif: { label: 'GIF', className: 'text-fuchsia-500' },
  webp: { label: 'WEBP', className: 'text-violet-500' },
  svg: { label: 'SVG', className: 'text-orange-500' },
  bmp: { label: 'BMP', className: 'text-cyan-500' },
  ico: { label: 'ICO', className: 'text-amber-500' },
};

function getExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

interface FileIconProps {
  filename: string;
  size?: number;
}

export function FileIcon({ filename, size = 12 }: FileIconProps) {
  const extension = getExtension(filename);
  const deviconClass = resolveFileIconClass(filename);

  if (deviconClass) {
    return (
      <i className={deviconClass} style={{ fontSize: size, lineHeight: 1 }} aria-hidden="true" />
    );
  }

  const imageMeta = IMAGE_ICON_META[extension];
  if (imageMeta) {
    return (
      <span
        className="relative inline-flex shrink-0 items-center justify-center"
        style={{ width: size, height: size }}
        title={`${imageMeta.label} image`}
      >
        <FileImage
          className={`shrink-0 ${imageMeta.className}`}
          style={{ width: size, height: size }}
          aria-hidden="true"
        />
      </span>
    );
  }

  return (
    <File
      className="shrink-0 text-foreground-passive"
      style={{ width: size, height: size }}
      aria-hidden="true"
    />
  );
}
