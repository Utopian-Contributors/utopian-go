/**
 * Edit profile: the photo, bio and location, then the passkey and the
 * recovery phrase. Those two open the same iOS sheet as the home page's
 * Settings (client/prefs/sheet.js), straight on their step: the first
 * passkey behind the password, the phrase and a new passkey in place of the
 * old one behind the passkey.
 *
 * Its own bundle, fetched by social.js on /social/edit only, so the timeline
 * carries neither these settings nor the passkey and dialog code under them.
 * Handed social.js's helpers so it carries no copies.
 */
import { busy } from "../js/busy.js";
import { el } from "../js/dom.js";
import { bin, lens, shrink } from "../js/shrink.js";
import { injectStyles } from "../js/ui.js";
import { open as openSheet } from "../prefs/sheet.js";

/*
 * Here, not in social.html, which has no room under its size guardrail.
 * An error line takes no room until it has words: empty, its min-height and
 * a paragraph's margins left a hole under the photo and under Save. On a
 * phone #m has no pad above, so the bar keeps off the panel's top edge.
 */
const CSS =
  ".ed-err{margin:8px 0 0}" +
  ".ed-err:empty{display:none}" +
  ".ed-def{display:block}.ed-def[hidden]{display:none}" +
  "@media (max-width:900px){body.soc #m>.detail-bar:has(>.ed-h){margin-top:12px}}";

/** 4…4, as an address or a credential id is shown in a row. */
const short = (s) => (s.length > 12 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s);

/** One setting: its name, its value in grey, and a chevron. Pressed, it opens what changes it. */
function settingRow(label, value, onclick) {
  return el(
    "button",
    { type: "button", class: "row", onclick },
    el("span", { text: label }),
    el("span", { class: "row-v", text: value }),
  );
}

/**
 * Only the settings, no card and no posts.
 * @param {{
 *   main: HTMLElement, me: () => any, pull: (path: string, opts?: object) => Promise<any>,
 *   send: (path: string, body?: object) => Promise<any>, show: () => void,
 *   photo: (name: string, rev: number) => HTMLElement | null, load: (attr: string, global: string) => Promise<any>,
 *   useSide: (on: boolean) => void, renderSide: (person: any) => void,
 * }} kit
 */
async function mount({ main, me: who, pull, send, show, photo, load, useSide, renderSide, progress }) {
  if (!who()) await pull("/api/social/me");
  const me = who();
  if (!me) {
    renderSide(null);
    main.replaceChildren(
      el("p", { class: "muted", text: "Log in to edit your profile." }),
    );
    return;
  }
  useSide(false);
  injectStyles("ed-css", CSS);
  // A passkey added or replaced in the sheet: the row says so once the server's `me` is back.
  const changed = () => void pull("/api/social/me").then(show, () => {});
  const bioInput = el("textarea", {
    id: "bio",
    maxlength: "160",
    text: me.bio,
  });
  const locInput = el("input", { id: "loc", maxlength: "40", value: me.loc });
  const saveErr = el("p", { class: "err ed-err", role: "alert" });
  const save = el(
    "form",
    { class: "tools" },
    el("label", { for: "bio" }, "Bio"),
    bioInput,
    el("p", { class: "hint", text: "Up to 160 characters." }),
    el("label", { for: "loc" }, "Location"),
    locInput,
    el("p", {
      class: "hint",
      text: "Up to 40 characters. Leave blank to clear.",
    }),
    el("button", { type: "submit", text: "Save" }),
    saveErr,
  );
  save.addEventListener("submit", (e) => {
    e.preventDefault();
    saveErr.textContent = "";
    // The answer carries the saved `me`, which the redraw fills the fields from.
    busy(save.querySelector("button"), () => send("/api/social/profile", { bio: bioInput.value, loc: locInput.value })).then(
      (done) => done && show(),
      (cause) => (saveErr.textContent = cause.message),
    );
  });

  const photoErr = el("p", { class: "err ed-err", role: "alert" });
  const file = el("input", { type: "file", accept: "image/*", id: "pic" });
  const old = photo(me.name, me.avatarRev);
  const word = me.avatarRev ? "Change photo" : "Add photo";
  const says = el("span", { text: word });
  /** The photo on show while one is sent: the old one's <img>, or one made for it. */
  const face = old || el("img", { class: "pfp", alt: "", width: "200", height: "200" });
  /**
   * The photo picked is the one on show at once, saying it is on its way up,
   * while it is made small and sent; should that fail, the old one is back.
   */
  file.addEventListener("change", async () => {
    const picked = file.files && file.files[0];
    photoErr.textContent = "";
    if (!picked) return;
    const was = face.src;
    const preview = URL.createObjectURL(picked);
    face.src = preview;
    says.before(face);
    says.textContent = "Uploading…";
    const finish = progress.start();
    try {
      // The profile copy stays within 14KB at the uploaded shape. The
      // timeline copy is at most 80px wide and 2KB: enough to see a face
      // beside a post, not enough to make a feed of them slow.
      const [full, tiny] = await shrink(
        picked,
        [
          [480, 0, 14 * 1024, 0.86],
          [80, 1, 2 * 1024, 0.7],
        ],
        (await load("av", "__avatar")).under(me.name),
      );
      await pull("/api/social/avatar", {
        method: "POST",
        body: bin([lens(tiny, full), tiny, full]),
      });
      show();
    } catch (cause) {
      photoErr.textContent = cause.message;
      if (old) face.src = was;
      else face.remove();
      says.textContent = word;
    } finally {
      finish();
      URL.revokeObjectURL(preview);
    }
    file.value = "";
  });

  /*
   * Back to the picture drawn at sign-up. Offered only over a photo of one's
   * own: the server says which it has, as the default is not a file the page
   * can tell apart by its revision.
   */
  const reset = el("button", { type: "button", class: "ghost ed-def", text: "Use default photo", hidden: true });
  reset.addEventListener("click", () => {
    photoErr.textContent = "";
    busy(reset, () => pull("/api/social/avatar", { method: "DELETE" })).then(
      (done) => done && show(),
      (cause) => (photoErr.textContent = cause.message),
    );
  });
  if (me.avatarRev) {
    pull("/api/social/avatar").then(
      (got) => (reset.hidden = !got.own),
      () => {},
    );
  }

  main.replaceChildren(
    el(
      "div",
      { class: "detail-bar" },
      el("a", { class: "back", href: `/social/u/${me.name}`, text: "Back" }),
      el("h2", { class: "ed-h", text: "Edit profile" }),
    ),
    el(
      "section",
      { class: "sec" },
      el("h3", { text: "General" }),
      el(
        "label",
        { class: "file", for: "pic" },
        old,
        says,
        file,
      ),
      reset,
      photoErr,
      save,
    ),
    el(
      "section",
      { class: "sec" },
      el("h3", { text: "Shop" }),
      el("div", { class: "rows" }, settingRow("Badge & status", "Shop", () => location.assign("/social/shop"))),
    ),
    el(
      "section",
      { class: "sec" },
      el("h3", { text: "Security" }),
      el(
        "div",
        { class: "rows" },
        settingRow("Passkey", me.passkey ? short(me.passkey.id) : "Not set up", () => openSheet("passkey", { me, onChange: changed })),
        settingRow("Recovery phrase", short(me.address), () => openSheet("phrase", { me, onChange: changed })),
      ),
    ),
  );
}

window.__edit = { mount };
