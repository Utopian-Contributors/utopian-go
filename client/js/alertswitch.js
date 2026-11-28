/**
 * One app's alerts as iOS's switch (js/ios-switch.css): flipped at the tap,
 * then turned on or off for this device (js/alerts.js), and put back with
 * the reason if that fails. Turned on, the device shows the notification
 * saying so.
 *
 * Used by the home page's Notifications sheet (client/prefs) and Social's notifications
 * (client/notes).
 */
import { el } from "./dom.js";
import { ALERT_APPS, setAlerts, supportText } from "./alerts.js";
import { injectStyles } from "./ui.js";
import CSS from "./ios-switch.css";

/**
 * @param {import("./alerts.js").AlertApp} app
 * @param {boolean} on whether this device has it on now
 * @param {{ say: (text: string, bad?: boolean) => void, onChange?: (apps: string[]) => void }} o
 *   `say` puts a line under the switch's group; `onChange` hears what is on afterwards.
 */
export function alertSwitch(app, on, { say, onChange }) {
  injectStyles("ios-sw-css", CSS);
  const input = /** @type {HTMLInputElement} */ (
    el("input", { class: "ios-sw", type: "checkbox", role: "switch", "aria-label": `${ALERT_APPS[app].name} notifications` })
  );
  input.checked = on;
  const why = supportText();
  if (why) input.disabled = true;

  let pending = false;
  // A second tap while the first is on its way would leave the switch saying
  // what the server never heard: it waits instead, without dimming.
  input.addEventListener("click", (e) => pending && e.preventDefault());
  input.addEventListener("change", async () => {
    const want = input.checked;
    pending = true;
    say("");
    try {
      const apps = await setAlerts(app, want);
      input.checked = apps.includes(app);
      if (want && input.checked) say(`${ALERT_APPS[app].name}: on. A notification just came to say so.`);
      onChange?.(apps);
    } catch (err) {
      input.checked = !want;
      say(supportText() || /** @type {Error} */ (err)?.message || "That did not work. Try again.", true);
      if (supportText()) input.disabled = true;
    } finally {
      pending = false;
    }
  });
  return input;
}
