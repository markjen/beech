// The Capacitor App plugin: the URL that opened the phone app (Universal
// Links on iOS, App Links on Android — server/src/appLinks.ts) and links
// tapped while it is running. Native only: on the web the app opens on the
// link itself, so there is nothing to hand over.

import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

/** The URL the app was opened with (a cold start through a link), if any. */
export async function launchUrl(): Promise<string | null> {
  if (!Capacitor.isNativePlatform()) return null;
  try {
    const launched = await App.getLaunchUrl();
    return launched?.url ?? null;
  } catch {
    return null;
  }
}

/**
 * Calls cb for every URL the app is opened with while it is running.
 * Returns an unsubscribe function. No-op on the web.
 */
export function onAppUrl(cb: (url: string) => void): () => void {
  if (!Capacitor.isNativePlatform()) return () => {};
  const handle = App.addListener('appUrlOpen', (e) => {
    if (e.url) cb(e.url);
  });
  return () => {
    void handle.then((h) => h.remove());
  };
}
