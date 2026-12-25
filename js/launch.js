/** Plays the launch animation once per visit; a reload (language, update) goes straight to the app. */
import { playLaunch } from './spiral.js';

const cover = document.getElementById('launch');
if (cover) {
  let seen = false;
  try {
    seen = !!sessionStorage.getItem('jn.launched');
    sessionStorage.setItem('jn.launched', '1');
  } catch { /* private mode: it plays again */ }
  if (seen) cover.remove();
  else playLaunch(cover).catch(() => cover.remove());
}
