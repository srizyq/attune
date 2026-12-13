// iPhone "swipe from the left edge to go back" in the app (the native side is in
// ios/App/App/SceneDelegate.swift). It is off on the tab-bar pages, where iOS
// apps don't swipe between tabs, and on sign-in and onboarding.
import { Capacitor } from '@capacitor/core';
import { WidgetBridge } from './widgetBridge';

const EDGE = 30;
let edgeStart = false;
let swipedAt = -Infinity;

const native = () => {
  try { return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('WidgetBridge'); } catch { return false; }
};

export function allowsSwipeBack(pathname) {
  return !/^\/($|(dashboard|food|coach|log)\/?$|login|onboarding|reset-password)/.test(pathname);
}

export function setSwipeBack(pathname) {
  if (!native()) return;
  Promise.resolve(WidgetBridge.setSwipeBack({ enabled: allowsSwipeBack(pathname) })).catch(() => {});
}

// When iOS takes over a touch for its own swipe, the page sees it cancelled.
export function initSwipeBack() {
  window.addEventListener('touchstart', (e) => { edgeStart = e.touches[0]?.clientX <= EDGE; }, { capture: true, passive: true });
  window.addEventListener('touchend', () => { edgeStart = false; }, true);
  window.addEventListener('touchcancel', () => { if (edgeStart) swipedAt = performance.now(); edgeStart = false; }, true);
}

// The swipe has already slid the old page away, so it mustn't animate again.
export const justSwipedBack = () => performance.now() - swipedAt < 1500;
