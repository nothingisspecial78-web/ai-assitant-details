import { driver, type Driver } from 'driver.js';

export interface DriverSpotlightOptions {
  overlayOpacity?: number;
  overlayColor?: string;
  stagePadding?: number;
  stageRadius?: number;
}

/**
 * Wraps `driver.js` (`highlight()` API without native popover) to provide
 * animated SVG stage cutouts, responsive resize/scroll tracking, and smooth
 * scroll-into-view while keeping our interactive 3D Avatar + Floating UI card free.
 */
export function syncDriverSpotlight(
  driverRef: { current: Driver | null },
  target: Element | string | null | undefined,
  options: DriverSpotlightOptions = {}
): void {
  if (typeof document === 'undefined') return;

  if (!target) {
    destroyDriverSpotlight(driverRef);
    return;
  }

  let resolvedEl: Element | null = null;
  if (typeof target === 'string') {
    try {
      resolvedEl = document.querySelector(target);
    } catch {
      resolvedEl = null;
    }
  } else if (document.contains(target)) {
    resolvedEl = target;
  }

  if (!resolvedEl) {
    destroyDriverSpotlight(driverRef);
    return;
  }

  if (!driverRef.current) {
    driverRef.current = driver({
      animate: true,
      duration: 280,
      allowClose: false,
      allowScroll: true,
      allowPageInteraction: true,
      disableActiveInteraction: false,
      overlayClickBehavior: 'none',
      overlayColor: options.overlayColor ?? '#0f172a',
      overlayOpacity: options.overlayOpacity ?? 0.28,
      stagePadding: options.stagePadding ?? 8,
      stageRadius: options.stageRadius ?? 12,
      smoothScroll: true,
      popoverClass: 'aia-driver-hidden-popover',
      allowedElements: ['.aia-guide-cursor-root', '.aia-guide-root', '.aia-root'],
    });
  }

  try {
    driverRef.current.highlight({
      element: resolvedEl,
      allowPageInteraction: true,
      disableActiveInteraction: false,
      scrollIntoView: { block: 'center', inline: 'center' },
    });
  } catch {
    // Ignore transient DOM unmount errors during navigation
  }
}

export function destroyDriverSpotlight(driverRef: { current: Driver | null }): void {
  if (!driverRef.current) return;
  try {
    driverRef.current.destroy();
  } catch {
    // ignore cleanup error
  }
  driverRef.current = null;
}
