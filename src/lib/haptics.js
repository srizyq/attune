// Small physical taps in the iPhone app. Everywhere else (a browser, an older
// build without the plugin) every call does nothing.
import { Capacitor } from '@capacitor/core';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';

function play(run) {
  try {
    if (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('Haptics')) Promise.resolve(run()).catch(() => {});
  } catch { /* never let a buzz break anything */ }
}

export const tapHaptic = () => play(() => Haptics.impact({ style: ImpactStyle.Light }));
export const sheetHaptic = () => play(() => Haptics.impact({ style: ImpactStyle.Medium }));
export const successHaptic = () => play(() => Haptics.notification({ type: NotificationType.Success }));

// The tab bar, the + button and on/off switches buzz wherever they appear.
const TAPPABLE = '.app-bottom-icon, .app-bottom-add, input.switch-input';
export function initHaptics() {
  document.addEventListener('click', (e) => { if (e.target?.closest?.(TAPPABLE)) tapHaptic(); }, true);
}
