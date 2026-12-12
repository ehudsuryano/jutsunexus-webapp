/**
 * Syllabus update notifications, as in the Android app (src/data/syllabusNotifications.ts).
 *
 * Students: the bell on a subscribed Drive syllabus. The browser gets a Firebase Cloud Messaging
 * token (web push), and the relay below joins it to the syllabus's topic, `jn.syl.<Drive file id>`,
 * the same topic the Android app joins. Browsers can't join topics themselves; the relay passes
 * the request on to Firebase and keeps nothing.
 *
 * Instructors: after "Upload latest changes", the relay is asked to notify that topic. It checks
 * with the instructor's Drive token that they own the file, then sends one message.
 *
 * Nothing is registered until someone turns a bell on: Firebase's script isn't even loaded.
 * The notification itself is shown by sw.js, in the language chosen here (see rememberLanguage).
 */
import { getMeta, setMeta } from './db.js';
import { lang } from './i18n.js';
import { driveFileIdFrom } from './drive.js';
import { listSubscriptions, setSubscriptionNotify } from './subscriptions.js';

export const NOTIFY_URL = 'https://nexus-notify.nexus-notify.workers.dev';
const APP = 'jn';

/** Firebase project "Nexus Notify", web app. Public by design, like the Android google-services.json. */
const FIREBASE = {
  apiKey: 'AIzaSyBOz5MqPI3dg3OqwMBp4caXq9QbjFEbYCg',
  authDomain: 'nexus-notify-f303b.firebaseapp.com',
  projectId: 'nexus-notify-f303b',
  messagingSenderId: '261801900485',
  appId: '1:261801900485:web:157d3efcd4c900f95233ac',
};
/** The public half of the project's Web Push key pair (Firebase → Cloud Messaging). */
const VAPID_KEY = 'BIW2kELvYnRQx7D_eL3PJfifycwo0Oc6vg6AeZD7mALyQXEGPgHhUhKYvAXQEiCJOEk3jYvumA3w9hsGoVSqy9A';
const SDK = 'https://www.gstatic.com/firebasejs/13.5.0/';

/** What this browser has joined: { token, files: [Drive file id] }. */
const JOINED_KEY = 'notifyJoined';
/** Read by sw.js, which can't see localStorage, to write the notification in this language. */
export const PREFS_CACHE = 'jn-prefs';

export class NotifyError extends Error {
  constructor(code) {
    super(code);
    this.code = code; // 'denied' | 'unsupported' | 'failed'
  }
}

/**
 * Web push needs a service worker and the Push API: every desktop browser, Android browsers,
 * and on iPhone only the app added to the Home Screen (iOS 16.4+).
 */
export function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
}

/** On an iPhone in Safari (not added to the Home Screen) push exists only after installing. */
export function needsInstallForPush() {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return ios && !pushSupported();
}

/** The Drive file a subscription follows; only Drive syllabi can notify (the relay checks Drive). */
export const notifyFileId = (sub) => driveFileIdFrom(sub.url);
export const canNotify = (sub) => !!notifyFileId(sub);

async function joined() {
  try {
    const v = await getMeta(JOINED_KEY, null);
    return v && typeof v.token === 'string' ? { token: v.token, files: new Set(v.files || []) } : { token: null, files: new Set() };
  } catch {
    return { token: null, files: new Set() };
  }
}

async function saveJoined(state) {
  await setMeta(JOINED_KEY, { token: state.token, files: [...state.files] });
}

let messagingPromise = null;
async function messaging() {
  if (!messagingPromise) {
    messagingPromise = (async () => {
      const [{ initializeApp, getApps }, fcm] = await Promise.all([import(`${SDK}firebase-app.js`), import(`${SDK}firebase-messaging.js`)]);
      const app = getApps()[0] || initializeApp(FIREBASE);
      return { fcm, messaging: fcm.getMessaging(app) };
    })().catch((e) => { messagingPromise = null; throw e; });
  }
  return messagingPromise;
}

/** This browser's FCM token (asks Firebase, which subscribes the service worker to web push). */
async function browserToken() {
  const { fcm, messaging: m } = await messaging();
  const registration = await navigator.serviceWorker.ready;
  return fcm.getToken(m, { vapidKey: VAPID_KEY, serviceWorkerRegistration: registration });
}

async function relay(path, fileId, token) {
  let r;
  try {
    r = await fetch(`${NOTIFY_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app: APP, fileId, token }),
    });
  } catch {
    throw new NotifyError('failed');
  }
  if (!r.ok) throw new NotifyError('failed');
}

export async function rememberLanguage() {
  try {
    const cache = await caches.open(PREFS_CACHE);
    await cache.put('notify-lang', new Response(lang));
  } catch { /* the worker then writes English */ }
}

/**
 * Turns notifications for one subscription on or off. Asks for the browser's permission when
 * turning on, so call it from a tap. Rejects with NotifyError.
 */
export async function setNotify(sub, on) {
  const fileId = notifyFileId(sub);
  if (!fileId) throw new NotifyError('unsupported');
  const state = await joined();
  if (on) {
    if (!pushSupported()) throw new NotifyError('unsupported');
    // Straight from the tap: browsers only show the permission prompt for one.
    const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (permission !== 'granted') throw new NotifyError('denied');
    let token;
    try {
      token = await browserToken();
    } catch {
      throw new NotifyError('failed');
    }
    if (state.token && state.token !== token) await rejoin(state, token);
    await relay('/subscribe', fileId, token);
    state.token = token;
    state.files.add(fileId);
    await saveJoined(state);
    await rememberLanguage();
  } else {
    // Off is kept even when the relay can't be reached: the next start tries to leave again.
    await setSubscriptionNotify(sub.id, false);
    if (state.token && state.files.has(fileId)) {
      await relay('/unsubscribe', fileId, state.token);
      state.files.delete(fileId);
      await saveJoined(state);
    }
    return;
  }
  await setSubscriptionNotify(sub.id, true);
}

/** The token changed (Firebase renews them): join every topic again with the new one. */
async function rejoin(state, token) {
  for (const fileId of state.files) await relay('/subscribe', fileId, token);
  state.token = token;
  await saveJoined(state);
}

/** Leaves a syllabus's topic when it is unsubscribed (best effort; the next start retries). */
export async function forgetSubscription(sub) {
  const fileId = notifyFileId(sub);
  const state = await joined();
  if (!fileId || !state.token || !state.files.has(fileId)) return;
  if (listSubscriptions().some((s) => s.id !== sub.id && s.notify && notifyFileId(s) === fileId)) return;
  try {
    await relay('/unsubscribe', fileId, state.token);
    state.files.delete(fileId);
    await saveJoined(state);
  } catch { /* retried at the next start */ }
}

/**
 * At start: makes what this browser has joined match the bells, and follows a renewed token.
 * Does nothing (and loads nothing) when no bell is on and nothing was ever joined.
 */
export async function syncNotifications() {
  try {
    const state = await joined();
    const wanted = new Set(listSubscriptions().filter((s) => s.notify).map(notifyFileId).filter(Boolean));
    if (!wanted.size && !state.files.size) return;
    if (!pushSupported()) return;
    if (wanted.size && Notification.permission === 'granted') {
      const token = await browserToken();
      if (state.token && state.token !== token) await rejoin(state, token);
      state.token = token;
      for (const fileId of wanted) {
        if (state.files.has(fileId)) continue;
        await relay('/subscribe', fileId, token);
        state.files.add(fileId);
      }
      await rememberLanguage();
    }
    for (const fileId of [...state.files]) {
      if (wanted.has(fileId) || !state.token) continue;
      await relay('/unsubscribe', fileId, state.token);
      state.files.delete(fileId);
    }
    await saveJoined(state);
  } catch { /* offline, or Firebase unreachable: tried again next start */ }
}

/**
 * Instructor side: after an update kept the same link, tells that syllabus's subscribers.
 * Resolves 'sent' | 'not-owner' | 'failed'.
 */
export async function notifySubscribers(fileId, name, driveToken) {
  try {
    const r = await fetch(`${NOTIFY_URL}/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driveToken}` },
      body: JSON.stringify({ app: APP, fileId, name: String(name || '').trim().slice(0, 80) }),
    });
    if (r.ok) return 'sent';
    return r.status === 403 ? 'not-owner' : 'failed';
  } catch {
    return 'failed';
  }
}
