import { appPrimaryColor, type SourceSnapshot } from '@branch/core';
import type { SectionedBuild } from './build';

// A code-only publication preserves changes made in the runner. Explicit edits
// to the authored icon/color still publish the new authored appearance.
export function publicationAppearance(base: SourceSnapshot, build: SectionedBuild) {
  const config = base.config && typeof base.config === 'object' && !Array.isArray(base.config) ? base.config : {};
  const iconPath = typeof config.icon === 'string' ? config.icon : undefined;
  const nextConfig = build.config && typeof build.config === 'object' && !Array.isArray(build.config) ? build.config : {};
  const nextIconPath = nextConfig.icon;
  const sameIcon = iconPath === nextIconPath && (!iconPath || base.manifest.published?.assets.find(asset => asset.path === iconPath)?.sha256 === build.assets.find(asset => asset.path === iconPath)?.sha256);
  const sameColor = config.title === build.title && appPrimaryColor(build.title, typeof config.primaryColor === 'string' ? config.primaryColor : undefined) === build.primaryColor;
  return {
    icon: base.manifest.published && sameIcon ? base.manifest.icon : build.icon,
    primaryColor: base.manifest.published && sameColor ? base.manifest.primaryColor : build.primaryColor,
  };
}
