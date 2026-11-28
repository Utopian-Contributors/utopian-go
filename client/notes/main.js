/**
 * Notifications: replies to your posts and re-posts of them.
 *
 * Its own bundle, fetched by social.js on /social/notifications only, beside
 * the notes it shows. Handed social.js's helpers so it carries no copies.
 */
import { el, nil } from "../js/dom.js";
import { alertSupport, alertsOn, supportText } from "../js/alerts.js";
import { alertSwitch } from "../js/alertswitch.js";
import { injectStyles } from "../js/ui.js";

/* Here, not in social.html, which has no room under its size guardrail. */
const CSS =
  ".nt-al{display:flex;align-items:center;gap:12px;margin:0 0 16px;padding:12px 16px;border-radius:16px;background:rgb(127 127 127/.1)}" +
  ".nt-al-t{flex:1;min-width:0;display:grid;gap:2px}.nt-al-t b{font-size:15px}" +
  ".nt-al-t span{font-size:13px;opacity:.7;line-height:1.35}";

/**
 * Social's alerts for this device, as a switch over the list: a push when
 * someone replies, re-posts or writes to you. Every app's are in the home
 * page's Notifications sheet (client/prefs).
 */
function alertsRow() {
  injectStyles("nt-al-css", CSS);
  const line = el("span", { text: supportText() || "Get a notification here when someone replies, re-posts or sends you a message." });
  const standing = line.textContent;
  const text = el(
    "div",
    { class: "nt-al-t" },
    el("b", { text: "Notifications on this device" }),
    line,
  );
  const box = el("div", { class: "nt-al" }, text);
  const sw = alertSwitch("social", false, {
    say: (t, bad) => {
      line.textContent = t || standing;
      line.style.color = bad && t ? "var(--bad, #e5484d)" : "";
    },
  });
  box.append(sw);
  if (alertSupport() === "ok") void alertsOn().then((apps) => (sw.checked = apps.includes("social")), () => {});
  return box;
}

/**
 * The ones you have not seen under New, the rest under Earlier, newest first.
 * Each opens its post.
 * @param {{ notes: object[] }} data
 * @param {{
 *   main: HTMLElement, send: (path: string, body?: object) => Promise<any>,
 *   face: (name: string, rev: number) => HTMLElement | null, useSide: (on: boolean) => void,
 *   marks: (name: string, mark?: string) => (HTMLElement | null)[],
 * }} kit
 */
function mount(data, { main, send, face, useSide, marks }) {
  useSide(false);
  const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const group = (title, notes) =>
    notes.length
      ? el(
          "section",
          { class: "abc", "aria-label": title },
          el("h3", { class: "abc-h", text: title }),
          ...notes.map((note) =>
            el(
              "a",
              { class: "friend nt", href: `/social/p/${note.post}` },
              face(note.from, note.avatarRev),
              el(
                "div",
                { class: "friend-main" },
                el("b", {}, note.from, ...marks(note.from, note.mark)),
                note.kind === "repost" ? " re-posted your post" : " replied to your post",
                el("time", { datetime: new Date(note.at).toISOString(), text: when.format(note.at) }),
              ),
            ),
          ),
        )
      : null;
  const fresh = data.notes.filter((note) => !note.seen);
  main.replaceChildren(
    alertsRow(),
    data.notes.length
      ? el("div", { class: "friends" }, group("New", fresh), group("Earlier", data.notes.filter((note) => note.seen)))
      : nil("ic-bell", "No notifications yet", "When someone replies to or re-posts one of your posts, you'll see it here."),
  );
  if (fresh.length) {
    // The answer's `me` has nothing unseen, which takes the badge down.
    send("/api/social/notes/seen").catch(() => {});
  }
}

window.__notes = { mount };
