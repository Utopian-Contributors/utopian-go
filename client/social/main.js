/**
 * Timeline, profile, a post.
 *
 * The document is static. This file asks who you are and fills the column.
 * Everything the timeline does not draw on its first paint is a bundle of its
 * own, fetched by the page that needs it and handed this file's helpers
 * (`kit`) so it carries no copies: the composer, the ticker cards, Friends,
 * Notifications, Edit profile, Messenger, Advertise, the Shop, the rail, Pay,
 * and the Log in dialog.
 */
import { goLogIn, openAccounts } from "../js/acct.js";
import { $, el, nil } from "../js/dom.js";
import { load } from "../js/lazy.js";
import { marks, statusPill } from "../js/marks.js";
import { B64, clock } from "../js/memo.js";
import { noZoom } from "../js/device.js";
import * as progress from "../js/progress.js";
import { readName, writeName } from "../js/me.js";
import { openSwap, swapUrl } from "../js/swap.js";
import { mountPwa } from "../js/pwa.js";
import { UTCC, utccShort, utccText } from "../js/utcc.js";
import { plainSwap } from "../js/plainswap.js";
import { noStickyHover } from "../js/hover.js";
import { busy } from "../js/busy.js";

plainSwap();
noStickyHover();

const main = $("m");
/** A post, laid over the timeline (social.css #pv) so the timeline under it keeps its place. */
const pv = $("pv");

/*
 * Loading. Every page draws its placeholder the moment it is asked for: grey
 * bars (.skl) in the shape and at the height of what will come, so the page
 * is laid out from its first paint and nothing moves when the answer lands.
 * What replaces a placeholder fades in (.fi), and so does a face or a photo
 * once its file has decoded (img.fd). The rules come with this file rather
 * than social.css: social.html, which inlines that, sits at its guardrail.
 * So do the Shop's marks (img.wear, after a name) and a profile's status pill
 * (.stp, on its picture's foot): the pill lies over the picture, and the one
 * mark drawn before this runs (src/pages.ts profileCard) carries its size.
 */
document.head.append(
  el("style", {
    text:
      ".skl{pointer-events:none;animation:skl 1.6s ease-in-out infinite}" +
      ".skl i{display:block;flex:none;max-width:100%;border-radius:6px;background:var(--ch)}" +
      "@keyframes skl{50%{opacity:.5}}" +
      ".fi{animation:fi .32s ease-out both}@keyframes fi{from{opacity:0}}" +
      "img.fd{transition:opacity .32s ease-out}img.fd:not(.ok){opacity:0}" +
      ":is(#bal,#badge,#mbadge):not([hidden]){animation:fi .32s ease-out}" +
      ".se:empty{animation:skl 1.6s ease-in-out infinite;background:var(--ch)}" +
      "img.wear{width:1em;height:1em;margin-left:.25em;vertical-align:-.12em}" +
      ".stp{position:absolute;bottom:8px;left:50%;translate:-50%;display:flex;gap:4px;align-items:center;padding:2px 9px 2px 4px;border-radius:99px;background:var(--pn);color:var(--t);font:600 12px/18px var(--ff);white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.25)}" +
      // Phones: #m has no pad above (social.css), so a page keeps off the panel's top here, its
      // outline and its real self alike, so nothing moves when it lands. Not the timeline's
      // filters (their own row), a profile (its card is above), Messenger's open chat or a new
      // post (their own heads); Messenger's list takes the same pad in its box.
      // The profile card's bars centre as the card does, not the posts under it. A section's
      // bars take its gutter as padding: a margin on a 100% bar ran off the right.
      // Messenger's rows inset 8px, as a.crow does; #sd has no --gut to give them.
      "@media (max-width:900px){body.soc:not(.profile,.chat,.newpost) #m:not(:has(>.flt)){padding-top:12px}" +
      "body.soc.chat .pn{padding-top:12px}" +
      "body.profile #sd .skl i{margin-inline:auto}" +
      "body.soc .sec.skl{padding-inline:var(--gut)}body.soc .sec.skl>i{margin-inline:0}}" +
      "body.soc .chats .friend{padding-inline:8px}" +
      "@media (prefers-reduced-motion:reduce){.skl,.fi,.se:empty,#bal,#badge,#mbadge{animation:none}img.fd{transition:none}}",
  }),
);

/** A grey bar `w` wide (any CSS length), `h` px tall and `t` px under what is above it. */
const bar = (w, h, t = 0) => el("i", { style: `width:${w};height:${h}px;margin-top:${t}px` });
/** A placeholder block, with the classes of what it stands in for so it sits where that will. */
const skl = (cls, ...kids) => el("div", { class: `${cls} skl`, "aria-hidden": "true" }, ...kids);
const many = (n, make) => Array.from({ length: n }, make);
/** A post of a line or two, with its face and its row of actions. */
const skPost = () =>
  skl("post", el("div", { class: "post-row" }, bar("40px", 40), el("div", { class: "post-main" }, bar("30%", 14, 3), bar("92%", 13, 14), bar("60%", 13, 8), bar("132px", 24, 24))));
/** A person's row, as Friends, Notifications and Messenger list them. */
const skRow = () => el("div", { class: "friend" }, bar("40px", 40), el("div", { class: "friend-main" }, bar("35%", 14, 4), bar("70%", 12, 10)));
/** `n` rows in a list's own box, so they keep its gutters. A friends list holds its rows in a group (.abc) under its heading, as the real one does. */
const skRows = (n, cls = "friends") =>
  skl(cls, ...(cls === "friends" ? [el("div", { class: "abc" }, el("div", { class: "abc-h" }, bar("48px", 17)), ...many(n, skRow))] : many(n, skRow)));
/** Find a person, as Friends and Messenger have it above their lists. */
const skFind = () => skl("find", bar("100%", 41, 4));
/** A page's bar: Back, at its size (a.back). */
const skBar = () => skl("detail-bar", bar("78px", 36));
/** A post's page: its bar with Back, then the post. */
const skDetail = () => [skBar(), skPost()];

/** What a page shows while it loads, in #m. The timeline draws its own (frameTimeline). */
function skeleton(page) {
  if (page === "profile") return many(3, skPost);
  // The error line under Find keeps its room while empty (client/friends), so the outline keeps it too.
  if (page === "friends") return [skFind(), el("p", { class: "err" }), skRows(4)];
  // The card that turns this device's notifications on (client/notes alertsRow), then the list.
  if (page === "notifications") return [skl("", bar("100%", 84), bar("100%", 0, 16)), skRows(5)];
  if (page === "shop") return [skBar(), skl("", bar("100%", 64, 14), bar("100%", 150, 14), bar("100%", 150, 14))];
  if (page === "edit")
    return [
      skBar(),
      skl("sec", bar("80px", 16, 18), bar("140px", 140, 14), bar("100%", 80, 32), bar("100%", 41, 40), bar("80px", 36, 40)),
    ];
  return [];
}

/** A profile's card: picture, name, a line about them, and the row of actions. */
const skCard = () => skl("", bar("200px", 200), bar("45%", 22, 12), bar("80%", 13, 14), bar("100%", 88, 14));

/** The rail (client/rail), until its answer: people to add, then the trending list. */
const skRail = () =>
  skl(
    "",
    bar("50%", 16, 4),
    ...many(2, () => el("div", { style: "display:flex;gap:10px;margin-top:14px" }, bar("36px", 36), bar("40%", 14, 4))),
    bar("60%", 16, 36),
    ...many(5, () => el("div", { style: "display:flex;gap:10px;margin-top:14px" }, bar("28px", 28), bar("30%", 14, 2))),
  );

/**
 * Whatever replaces a placeholder in `box` fades in: a page's own render or a
 * bundle's (Friends, Notifications, Edit profile, Messenger) alike, so none of
 * them has to know. Watching rather than calling: a bundle may empty the box
 * first and fill it after an await, so a placeholder gone marks the box until
 * something comes. A record runs before the next paint, so nothing shows
 * before its fade starts. What still holds a placeholder (a list drawn ahead
 * of its rows) comes as it is; its rows fade when they land.
 */
function fadeInto(box) {
  let waiting = false;
  new MutationObserver((records) => {
    for (const record of records) {
      if ([...record.removedNodes].some((node) => node.classList?.contains("skl"))) waiting = true;
      if (!waiting) continue;
      for (const node of record.addedNodes) {
        if (!(node instanceof Element) || node.matches(".skl")) continue;
        waiting = false;
        if (!node.querySelector(".skl")) node.classList.add("fi");
      }
    }
  }).observe(box, { childList: true });
}
fadeInto(main);
fadeInto(pv);
fadeInto($("side"));
// Done fading, the class goes, so a card moved later does not fade in again.
addEventListener("animationend", (e) => e.animationName === "fi" && /** @type {Element} */ (e.target).classList.remove("fi"));

/** A face or a photo comes in with a fade once its file has decoded, rather than in pieces. */
function fadeImg(img) {
  img.classList.add("fd");
  const ok = () => img.classList.add("ok");
  img.addEventListener("load", ok, { once: true });
  img.addEventListener("error", ok, { once: true });
  return img;
}

/** @type {null | {name: string, address: string, bio: string, loc: string, avatarRev: number, passkey: false | {id: string}, nextPost: number, wait: number, unseen: number}} */
let me = null;
/** Object URLs of photos in an open composer, freed when the page is redrawn. */
const drafts = [];

function ago(at) {
  const s = Math.max(0, (Date.now() - at) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function route() {
  const ad = location.pathname.match(/^\/social\/ads(?:\/(new|[A-Za-z0-9_-]{1,32}))?\/?$/);
  if (ad) return { page: "ads", id: ad[1] || "" };
  const m = location.pathname
    .replace(/\/+$/, "")
    .match(
      /^\/social(?:\/(saved|friends|notifications|edit|shop|c|new)|\/p\/([A-Za-z0-9_-]{1,32})|\/u\/([a-z0-9_]{3,16})|\/c\/[a-z0-9_]{3,16})?$/,
    );
  if (!m) return { page: "missing" };
  if (m[1] === "c" || location.pathname.startsWith("/social/c/")) return { page: "chat" };
  if (m[2]) return { page: "post", id: m[2] };
  if (m[3]) return { page: "profile", name: m[3] };
  return { page: m[1] || "timeline" };
}

/** The header's buttons, signed in or out. The server drew them already (src/pages.ts); this keeps them right. */
function paintAccount(signed) {
  $("out").hidden = $("aw").hidden = !signed;
  $("in").hidden = signed;
}

function applyMe(next) {
  // A timeline kept under an open post was drawn for whoever was signed in
  // then; Back draws it afresh instead.
  if ((next?.name || "") !== (me?.name || "") && !pv.hidden) main.replaceChildren();
  me = next;
  // Every account has a passkey; one without is held to adding it (client/js/login.js). An automated one runs under its admin's.
  if (me && me.passkey === false && !me.automated) {
    const name = me.name;
    load("lg", "__login").then((login) => login.setupPasskey(name, null, show), () => {});
  }
  const link = $("me");
  const badge = $("badge");
  // My Profile always shows, so the tab bar never reflows once the session is known.
  paintAccount(!!me);
  const unread = $("mbadge");
  badge.hidden = !(me?.unseen > 0);
  unread.hidden = !(me?.unread > 0);
  link.href = me ? `/social/u/${me.name}` : "/social";
  showBalance();
  if (!me) return;
  badge.textContent = me.unseen;
  unread.textContent = me.unread;
}

function markNav() {
  const { page, name } = route();
  // "profile" is the My Profile tab, so another person's page must not light it.
  const key =
    page === "edit"
      ? "profile"
      : page !== "profile"
        ? page
        : me && name === me.name
          ? page
          : "";
  for (const a of document.querySelectorAll("#tb [data-nav]")) {
    const on = a.dataset.nav === key;
    a.classList.toggle("on", on);
    if (on) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const titles = {
    timeline: "Timeline",
    edit: "Edit profile",
    friends: "Friends",
    post: "Post",
    chat: "Messenger",
    notifications: "Notifications",
    ads: "Advertise",
    shop: "Shop",
  };
  document.title = `${titles[page] || name || "Social"} | Social`;
}

/**
 * JSON in, JSON out. A 401 means the session is gone, so the header forgets
 * who you are. A wrong password while signed in is a 403 and changes nothing;
 * one asking for a passkey the account has not got carries `passkey: false`.
 */
async function pull(path, opts = {}) {
  /** @type {Record<string, string>} */
  const headers = { Accept: "application/json" };
  const body = opts.body;
  if (body instanceof Blob) headers["Content-Type"] = body.type || "image/jpeg";
  else if (body != null) headers["Content-Type"] = "application/json";
  // A failed fetch says "Failed to fetch" or "Load failed", by browser; a button saying why it undid itself says this.
  const res = await fetch(path, { method: opts.method || "GET", headers, body }).catch(() => {
    throw new Error("No connection.");
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    applyMe(null);
    writeName("");
  } else if (data.me !== undefined) {
    applyMe(data.me);
    writeName(data.me?.name);
  }
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong."), { passkey: data.passkey });
  return data;
}

/** POST a JSON object. */
function send(path, obj) {
  return pull(path, { method: "POST", body: JSON.stringify(obj || {}) });
}

/**
 * To the login page, or with "register" the sign-up page (client/auth), and
 * back to `to`, this page unless said, once someone is in.
 *
 * @param {"login" | "register"} [mode]
 * @param {string} [to]
 */
function openAuth(mode = "login", to) {
  goLogIn(to, mode === "register");
}

/**
 * A web address, an @name, or a $ticker (read as src/social/callouts.ts reads
 * one). The address is tried first, so a name or a ticker inside one stays
 * part of it.
 */
const LINK = /(https?:\/\/|www\.)[^\s<>"]+|(^|[^a-z0-9_])@([a-z0-9_]{3,16})|(?<![\w$])\$([a-z][a-z0-9]{1,11})(?!\w)/gi;

/** Drops the punctuation a sentence puts after an address, and a ")" that closes the sentence's bracket rather than the address's. */
function trimUrl(raw) {
  let url = raw;
  for (;;) {
    const end = url.at(-1);
    if (/[.,;:!?'\]]/.test(end) || (end === ")" && url.split(")").length > url.split("(").length)) url = url.slice(0, -1);
    else return url;
  }
}

/** An anchor for an address typed into a post, or null when it does not parse. */
function webLink(url) {
  const href = /^www\./i.test(url) ? `https://${url}` : url;
  try {
    new URL(href);
  } catch {
    return null;
  }
  const bare = url.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");
  return el("a", {
    href,
    target: "_blank",
    rel: "noopener nofollow ugc",
    title: href,
    text: bare.length > 40 ? `${bare.slice(0, 39)}…` : bare,
  });
}

/** Where this site's search answers: its own domain, and wherever this page is served from. */
const SEARCH_HOSTS = new Set(["utopiango.com", "www.utopiango.com", location.host]);

/**
 * The first link in `text` to a search on this site, as {q, t, lang}, or
 * null. A search page is `/?q=…` (`/search?q=…` redirects there), with the
 * tab in `t` and the language in `lang` (client/js/url.js).
 */
function searchIn(text) {
  for (const match of text.matchAll(LINK)) {
    if (!match[1]) continue;
    const raw = trimUrl(match[0]);
    let url;
    try {
      url = new URL(/^www\./i.test(raw) ? `https://${raw}` : raw);
    } catch {
      continue;
    }
    if (!SEARCH_HOSTS.has(url.host.toLowerCase()) || !/^\/(search\/?)?$/.test(url.pathname)) continue;
    const q = (url.searchParams.get("q") || "").trim().slice(0, 400);
    if (q) return { q, t: url.searchParams.get("t") || "web", lang: (url.searchParams.get("lang") || "").slice(0, 16) };
  }
  return null;
}

/**
 * The search a post's words link to, as its tabs and first results: their
 * own bundle (client/serp), which fills this box, or takes it away when the
 * search finds nothing.
 */
function serp(found) {
  if (!found) return null;
  const box = el("div", { class: "se" });
  load("se", "__serp").then((s) => s.fill(box, found), () => box.remove());
  return box;
}

/** `coins` are a post's callouts: a ticker that got a card is blue, and opens its chart as the card does. */
function linkedText(text, coins) {
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const match of text.matchAll(LINK)) {
    if (match[4]) {
      const key = match[4].toUpperCase();
      // Posts from before tickers were kept name only their symbols.
      const coin = coins?.find((c) => (c.tickers || [c.symbol.toUpperCase()]).includes(key));
      if (!coin) continue;
      frag.append(text.slice(last, match.index), el("a", { class: "cashtag", href: `/wallet?t=${coin.mint}`, text: match[0] }));
      last = match.index + match[0].length;
      continue;
    }
    if (match[1]) {
      const url = trimUrl(match[0]);
      const link = webLink(url);
      if (!link) continue;
      frag.append(text.slice(last, match.index), link);
      last = match.index + url.length;
      continue;
    }
    const start = match.index + match[2].length;
    frag.append(text.slice(last, start));
    const name = match[3].toLowerCase();
    frag.append(el("a", { href: `/social/u/${name}`, text: `@${name}` }));
    last = start + match[0].length - match[2].length;
  }
  frag.append(text.slice(last));
  return frag;
}

/**
 * 200px wide, height from the file. No picture until one has been uploaded.
 * The height attribute only reserves a square until the file says otherwise.
 */
function photo(name, rev) {
  if (!rev) return null;
  return fadeImg(el("img", { class: "pfp", src: `/social/a/${name}?v=${rev}`, alt: "", width: "200", height: "200" }));
}

/**
 * Pay this person, or on your own profile, get paid. The dialog is its own
 * bundle (client/pay), fetched on the first press.
 */
function payButton(person) {
  if (!person.address) return null;
  if (me?.name === person.name) return swapButton();
  const button = el("button", {
    type: "button",
    class: "pa pay",
    text: "Pay",
    onclick: () =>
      busy(button, async () =>
        (await load("py", "__pay")).open({
          to: { name: person.name, address: person.address },
          me,
          login: () => openAuth("login"),
          // Not yet confirmed when it returns, and /api/balances keeps an answer for 5 s.
          sent: () => setTimeout(() => showBalance(true), 6000),
        }),
      ).catch(() => (button.textContent = "Could not open Pay")),
  });
  return button;
}

/**
 * Your own profile has no one to pay: Swap instead, which opens the trade
 * dialog on UTCC, bought with SOL ("Trade UTCC"), the wallet page's Swap. The
 * dialog is the swap bundle, fetched on the first press.
 */
function swapButton() {
  const button = el("button", {
    type: "button",
    class: "pa",
    "data-ic": "swap",
    text: "Swap",
    onclick: () =>
      busy(button, () =>
        openSwap({
          ...UTCC,
          fallback: swapUrl(UTCC.mint),
          mode: "buy",
          // Not yet confirmed when it closes, and /api/balances keeps an answer for 5 s.
          onClose: (sent) => sent && setTimeout(() => showBalance(true), 6000),
        }),
        // The bundle would not load; Jupiter's own page is the floor.
      ).catch(() => (location.href = swapUrl(UTCC.mint))),
  });
  return button;
}

/** Show or hide the profile card. */
function useSide(show) {
  $("sd").hidden = !show;
  $("mn").classList.toggle("solo", !show);
}

/**
 * The profile card; nobody to show (signed out) hides it — Log in is in the header.
 *
 * Its actions are one row of tiles, like the wallet's: Pay, Add and Message on
 * someone else's, Pay and Edit profile on your own. Their marks are social.css
 * [data-ic]. Signed out, Add asks you to log in. Once added it says Friends and
 * does nothing more; Friends is where people come off.
 */
function renderSide(person) {
  if (!person) return useSide(false);
  useSide(true);
  const own = me?.name === person.name;
  const added = () => {
    add.disabled = true;
    add.textContent = "Friends";
  };
  const add = el("button", {
    type: "button",
    class: "pa",
    "data-ic": "add",
    text: "Add",
    // Friends at once; should the server say no, it says why for a moment and is Add again.
    onclick: () => {
      if (!me) return openAuth("login");
      added();
      send("/api/social/friends", { username: person.name }).catch((cause) => {
        add.textContent = cause.message;
        setTimeout(() => {
          add.textContent = "Add";
          add.disabled = false;
        }, 3000);
      });
    },
  });
  if (person.friend) added();
  // The card came with the page (src/pages.ts): keep its picture, so it is not drawn twice.
  const pic = photo(person.name, person.avatarRev);
  const had = $("side").querySelector("img.pfp");
  const [badge, status] = (person.mark || "").split(" ");
  const bits = [
    pic && el("div", { class: "pfw" }, had && had.getAttribute("src") === pic.getAttribute("src") ? had : pic, statusPill(status)),
    el(
      "div",
      { class: "name" },
      el("h2", {}, person.name, marks(person.name, badge)[0]),
      person.loc ? el("span", { class: "muted", text: `[${person.loc}]` }) : null,
    ),
    person.bio ? el("p", { class: "ld" }, linkedText(person.bio, [])) : null,
    el(
      "div",
      { class: "pacts" },
      payButton(person),
      own ? null : add,
      own
        ? el("a", { class: "pa", "data-ic": "edit", href: "/social/edit", text: "Edit profile" })
        : el("a", { class: "pa", "data-ic": "msg", href: `/social/c/${person.name}`, text: "Message" }),
    ),
  ];
  $("side").replaceChildren(...bits.filter(Boolean));
}

/**
 * A sponsored post, as the server picked it for this timeline: the title as
 * its caption, the banner, and a link row with the call to action. The whole
 * card is the ad's link, which the server only stores as https.
 */
function adPost(ad) {
  const link = el(
    "span",
    { class: "sad-l" },
    el("img", { src: "/ic-link.svg", alt: "", width: "16", height: "16" }),
    el("span", {}, el("b", { text: ad.cta }), ` · ${ad.host}`),
  );
  return el(
    "a",
    { class: "post sad", href: /^https:\/\//.test(ad.url) ? ad.url : "#", target: "_blank", rel: "noopener sponsored" },
    el(
      "div",
      { class: "post-row" },
      face(ad.owner, ad.ownerRev),
      el(
        "div",
        { class: "post-main" },
        el("div", { class: "who-row" }, el("span", { class: "who" }, ad.owner, ...marks(ad.owner, ad.ownerMark)), el("span", { class: "via", text: "Sponsored" })),
        el("p", { text: ad.title }),
        ad.img
          ? el(
              "picture",
              { class: "sad-b" },
              el("source", { media: "(max-width: 900px)", srcset: ad.imgM }),
              el("img", { src: ad.img, alt: "", width: "1200", height: "400", decoding: "async" }),
            )
          : null,
        link,
      ),
    ),
  );
}

/** The post open on /social/p/:id. Null on every other page. */
let detail = null;

/** The composer's bundle (client/compose) once it is here, so a page that waited for it draws it at once. */
let compose = null;

/*
 * On a phone the reply box lies over the end of a post's page, which pads
 * itself as tall as the box is (social.css --rb): the box grows with what is
 * typed, and with the photos and the memo put on it.
 */
const replySize = new ResizeObserver(([entry]) => pv.style.setProperty("--rb", `${Math.ceil(entry.borderBoxSize[0].blockSize)}px`));

/**
 * The reply box under an opened post: the composer, set to answer it, with
 * words, photos and a voice memo as a post has. On a phone it runs along the
 * bottom of the screen in the tabs' place (social.css body.detail). The page
 * asks for the bundle beside the post, so it is here already; a page drawn
 * without it gets the box when the bundle comes. `done` takes each reply.
 */
function replyBox(post, done) {
  if (!me) return null;
  if (compose) return compose.replyBox(kit, post, done);
  const box = el("div", { class: "composer replying" });
  load("cp", "__compose").then((c) => {
    compose = c;
    if (!box.isConnected) return;
    const real = c.replyBox(kit, post, done);
    box.replaceWith(real);
    replySize.disconnect();
    replySize.observe(real);
  }, () => {});
  return box;
}

/**
 * Save or re-post, shown at the press and sent after it, then redraw only that
 * post's buttons. Should the server say no, the post goes back to how it was
 * and the error borrows the button's label for a moment, so it still says
 * what it does.
 */
function react(kind, post, inDetail, label, props) {
  const button = el("button", { type: "button", class: "act", text: label, ...props });
  button.addEventListener("click", () => {
    if (!me) return openAuth("login");
    // One at a time: the server flips a save, so two presses in flight could be answered in either order.
    if (post.pending) return;
    post.pending = true;
    const was = { saved: post.saved, reposted: post.reposted };
    if (kind === "plus") post.saved = !post.saved;
    else post.reposted = true;
    let row = button.closest(".acts");
    /** The action row again, as `post` now says. Only the row: swapping the whole card would rebuild its images, which blink as they decode again. */
    const redraw = () => {
      const acts = renderPost(post, inDetail).querySelector(".acts");
      row.replaceWith(acts);
      return (row = acts);
    };
    const card = button.closest("article");
    // Un-saving on a timeline of saved posts only takes the post off it,
    // with what it was drawn under. A post drawn above a reply stays.
    const gone =
      !post.saved && kind === "plus" && route().page === "timeline" && shown.saved && card.id ? card.closest(".thread") || card : null;
    const back = gone && [gone.parentNode, gone.nextSibling];
    if (gone) gone.remove();
    // Just saved: the new mark springs in (social.css .act.plus.pop).
    else if (kind === "plus" && post.saved) redraw().querySelector(".plus").classList.add("pop");
    else redraw();
    send(`/api/social/${kind}`, { post: post.id }).then(
      (data) => {
        post.pending = false;
        if (kind === "plus" && data.saved !== post.saved) {
          post.saved = data.saved;
          if (!gone) redraw();
        }
      },
      (cause) => {
        post.pending = false;
        Object.assign(post, was);
        if (back) back[0].insertBefore(gone, back[1]);
        const said = back ? button : kind === "plus" ? redraw().firstElementChild : redraw().lastElementChild;
        said.textContent = cause.message;
        said.disabled = true;
        setTimeout(() => {
          said.textContent = label;
          said.disabled = kind === "repost" && post.reposted;
        }, 3000);
      },
    );
  });
  return button;
}

function postActions(post, inDetail, replies) {
  // No label: social.css draws the mark into the empty button.
  const plus = react("plus", post, inDetail, "", {
    class: post.saved ? "act plus saved" : "act plus",
    "aria-label": post.saved ? "Remove from saved" : "Save",
  });
  // A re-post already points at an original. Another re-post would chain a copy.
  const repost = post.repost
    ? null
    : react("repost", post, inDetail, post.reposted ? "reposted" : "re-post", { disabled: post.reposted });
  return el("div", { class: "acts" }, plus, replies, repost);
}

/** Timeline face: the small file, 40px wide, a square until the file loads. */
function face(name, rev) {
  if (!rev) return null;
  return fadeImg(el("img", { class: "mini", src: `/social/t/${name}?v=${rev}`, alt: "", width: "40", height: "40" }));
}

function thumb(name, rev) {
  const img = face(name, rev);
  if (!img) return null;
  return el("a", { href: `/social/u/${name}`, class: "mini-link" }, img);
}

/** Pictures in a row. A re-post shows the original's files. */
function gallery(post) {
  const n = post.photos || 0;
  if (!n) return null;
  const id = post.repost || post.id;
  const row = el("div", { class: "gallery", role: "group", "aria-label": "Photos" });
  // The large copies, for the carousel a tap opens (client/photos).
  const full = [];
  for (let i = 0; i < n; i++) {
    full.push(`/social/i/${id}/${i}`);
    const img = el("img", {
      src: full[i],
      alt: n > 1 ? `Photo ${i + 1} of ${n}, opens larger` : "Photo, opens larger",
      loading: "lazy",
      decoding: "async",
      tabindex: "0",
      role: "button",
    });
    const view = () => load("pv", "__photos").then((pv) => pv.open(full, i), () => {});
    // A tap or a click leaves no focus on the photo, so closing the viewer
    // hands it back to nothing and no ring is drawn; Enter keeps it, ring and all.
    img.addEventListener("mousedown", (e) => e.preventDefault());
    img.addEventListener("click", () => {
      img.blur();
      view();
    });
    img.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      view();
    });
    // The box pulses until the file has decoded, already the picture's shape:
    // a lone one no taller than 4:5, cropped to that. A post whose sizes the
    // server lacks keeps social.css's box.
    const pic = el("picture", { class: "ld" }, el("source", { media: "(max-width: 900px)", srcset: `${full[i]}?m=1` }), img);
    const size = post.sizes?.[i];
    if (size) pic.style.aspectRatio = n === 1 && size[0] / size[1] < 4 / 5 ? "4 / 5" : `${size[0]} / ${size[1]}`;
    fadeImg(img);
    const done = () => pic.classList.remove("ld");
    img.addEventListener("load", done, { once: true });
    img.addEventListener("error", () => (done(), pic.classList.add("bad")), { once: true });
    row.append(pic);
  }
  row.addEventListener("click", (event) => event.stopPropagation());
  return row;
}

/** One of the app's marks (base.css .mk), as a button's whole face. social.css sizes it. */
function icon(mark) {
  return `<i class="mk ${mark}" aria-hidden="true"></i>`;
}

/** The memo playing now. Starting another pauses it, and so does leaving the page. */
let playing = null;

/**
 * A voice memo: play, the recording's shape, and how long it is.
 *
 * Nothing is fetched until play is pressed, so a timeline of memos costs
 * only their bars. The length drawn is the one posted, not the file's: a
 * browser's own recording often does not say how long it is, and Chrome
 * reports Infinity for one until it has played to the end.
 *
 * `src` is the file's address, or an element with none yet: Messenger's memos
 * are sealed, and a press plays the element before its file is opened. A play
 * with no file waits, and starts once the file is given.
 * @param {string | HTMLAudioElement} src
 */
function memoPlayer(src, ms, wave) {
  const go = el("button", { type: "button", class: "memo-go", "aria-label": "Play voice memo" });
  go.innerHTML = icon("ic-play");
  const bars = el("div", { class: "wave" });
  for (const ch of wave) {
    const bar = el("i");
    bar.style.height = `${12 + Math.round((Math.max(0, B64.indexOf(ch)) / 63) * 88)}%`;
    bars.append(bar);
  }
  const time = el("span", { class: "memo-t", text: clock(ms) });
  const total = ms / 1000;
  let audio = null;
  let frame = 0;
  let lit = -1;

  function paint() {
    const at = audio ? audio.currentTime : 0;
    const n = Math.min(wave.length, Math.round((at / total) * wave.length));
    if (n !== lit) {
      lit = n;
      [...bars.children].forEach((bar, i) => bar.classList.toggle("on", i < n));
    }
    // The length until it starts; after that, how far in it is.
    time.textContent = clock(at > 0 ? at * 1000 : ms);
  }

  function loop() {
    paint();
    frame = requestAnimationFrame(loop);
  }

  function player() {
    if (audio) return audio;
    // Only an element has play().
    audio = src.play ? src : new Audio(src);
    audio.addEventListener("play", () => {
      if (playing && playing !== audio) playing.pause();
      playing = audio;
      go.innerHTML = icon("ic-pause");
      go.setAttribute("aria-label", "Pause voice memo");
      cancelAnimationFrame(frame);
      loop();
    });
    audio.addEventListener("pause", () => {
      cancelAnimationFrame(frame);
      go.innerHTML = icon("ic-play");
      go.setAttribute("aria-label", "Play voice memo");
      paint();
    });
    audio.addEventListener("ended", () => {
      audio.currentTime = 0;
      paint();
    });
    audio.addEventListener("error", () => {
      go.disabled = true;
      time.textContent = "Can’t play";
    });
    return audio;
  }

  go.addEventListener("click", () => {
    const a = player();
    if (a.paused) a.play().catch(() => {});
    else a.pause();
  });
  // A tap on the bars jumps there, and plays from there.
  bars.addEventListener("click", (event) => {
    const box = bars.getBoundingClientRect();
    const a = player();
    a.currentTime = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * total;
    // Already playing, play() does nothing.
    a.play().catch(() => {});
    paint();
  });
  return el("div", { class: "memo", role: "group", "aria-label": "Voice memo" }, go, bars, time);
}

/** A post's memo. A re-post plays the original's file. */
function memo(post) {
  if (!post.audio) return null;
  return memoPlayer(`/social/v/${post.repost || post.id}`, post.audio, post.wave);
}

/**
 * The tickers the post calls out ($SOL), as cards under its pictures and memo:
 * their own bundle (client/coins), which fills this box. Its placeholders
 * hold each card's height until the prices come.
 */
function coins(post) {
  if (!post.coins?.length) return null;
  const box = el("div", { class: "coins" }, ...post.coins.map(() => el("i")));
  load("cc", "__coins").then((c) => c.fill(box, post.coins), () => box.remove());
  return box;
}

/** A post's words past this many wait behind See more. */
const FOLD = 256;

/**
 * Where a long post's words fold: at the last space or line break before
 * FOLD, so no word is cut. With no space near it, at FOLD itself, moved back to before an
 * address, a name or a ticker that would run across it.
 */
function foldAt(text) {
  for (let space = FOLD; space > FOLD - 40; space--) if (/\s/.test(text[space])) return space;
  let cut = FOLD;
  for (const match of text.matchAll(LINK)) {
    if (match.index >= cut) break;
    if (match.index + match[0].length > cut) cut = match.index;
  }
  // Not between the two halves of an emoji.
  if (/[\ud800-\udbff]/.test(text[cut - 1] || "")) cut -= 1;
  return cut || FOLD;
}

/**
 * A post's words, its links in them. Past FOLD the rest waits behind See
 * more, which opens it in place. `whole` is a post open on its own page,
 * which is there to be read.
 */
function words(post, whole) {
  const body = el("p");
  if (!post.text) body.hidden = true;
  else if (whole || post.text.length <= FOLD) body.append(linkedText(post.text, post.coins));
  else {
    const more = el("button", { type: "button", class: "see", text: "See more" });
    more.addEventListener("click", () => body.replaceChildren(linkedText(post.text, post.coins)));
    // A cut after a full stop or a comma ends on the ellipsis alone.
    const shown = post.text.slice(0, foldAt(post.text)).replace(/[\s.,;:]+$/, "");
    body.append(linkedText(shown, post.coins), "… ", more);
  }
  return body;
}

function renderPost(post, inDetail) {
  const replies = el("a", { class: "act", href: `/social/p/${post.id}`, text: `reply (${post.replies || 0})` });
  const block = el(
    "article",
    // data-id is on every card of the post, one drawn above a reply too, so
    // each catches up with what was done on the post's page (showOver).
    { class: "post", id: `p-${post.id}`, "data-id": post.id },
    el(
      "div",
      { class: "post-row" },
      thumb(post.repostBy || post.by, post.repostBy ? post.originalRev : post.avatarRev),
      el(
        "div",
        { class: "post-main" },
        el(
          "div",
          { class: "who-row" },
          el(
            "a",
            { class: "who", href: `/social/u/${post.repostBy || post.by}` },
            post.repostBy || post.by,
            ...marks(post.repostBy || post.by, post.repostBy ? post.originalMark : post.mark),
          ),
          post.repostBy
            ? el(
                "span",
                { class: "via" },
                " (re-posted by ",
                el("a", { href: `/social/u/${post.by}` }, post.by, ...marks(post.by, post.mark)),
                ")",
              )
            : null,
          el("time", { text: ago(post.at), datetime: new Date(post.at).toISOString() }),
        ),
        words(post, inDetail),
        gallery(post),
        memo(post),
        coins(post),
        serp(post.text ? searchIn(post.text) : null),
        postActions(post, inDetail, replies),
      ),
    ),
  );
  if (!inDetail) {
    // The rest of the card opens the post too. Handing the click to the link,
    // modifier keys and all, keeps Cmd-click opening a new tab.
    block.addEventListener("click", (event) => {
      if (!event.target.closest("a, button, form, input, .gallery, .memo, .se")) replies.dispatchEvent(new MouseEvent("click", event));
    });
  }
  return block;
}

/**
 * Cards one under the other, a line from each face down to the next: a reply
 * under what it answers. The line is broken where posts between two were left
 * out, as between a thread's first post and a reply further down. The last
 * card is the one the rest are drawn for; only it keeps its id, so a page of
 * the timeline knows which posts it already has.
 */
function thread(cards) {
  return el(
    "div",
    { class: "thread" },
    ...cards.map((card, i) => {
      // The line hangs from the face; a post with no picture keeps the face's column all the same.
      const row = card.block.querySelector(".post-row");
      if (!row.querySelector(":scope > .mini-link")) row.prepend(el("span", { class: "mini-link" }));
      const next = cards[i + 1];
      if (!next) return card.block;
      card.block.removeAttribute("id");
      card.block.classList.add("up");
      if (next.post.replyTo !== card.post.id) card.block.classList.add("gap");
      return card.block;
    }),
  );
}

/** A post on a timeline or a profile. A reply comes under what it answers (Card.context). */
function entry(post) {
  const block = renderPost(post);
  if (!post.context?.length) return block;
  return thread([...post.context.map((above) => ({ post: above, block: renderPost(above) })), { post, block }]);
}

function paintDetail() {
  const post = detail.post;
  const back = el("a", { class: "back", href: "/social", text: "Back" });
  back.addEventListener("click", (event) => {
    const ref = document.referrer;
    // Opened over the timeline (showOver), the entry before this one is that timeline.
    if (history.state?.over || (ref.startsWith(location.origin) && history.length > 1)) {
      event.preventDefault();
      history.back();
    }
  });
  const views = el("p", {
    class: "views",
    text: post.views === 1 ? "1 view" : `${post.views} views`,
  });
  const focus = renderPost(post, true);
  const replies = el("div", { class: "replies" }, ...detail.replies.map((reply) => renderPost(reply)));
  // Only the new card and the post's action row: drawing the page again would
  // blink every picture on it.
  const form = replyBox(post, (reply) => {
    detail.replies.push(reply);
    post.replies += 1;
    const card = renderPost(reply);
    replies.append(card);
    focus.querySelector(".acts").replaceWith(renderPost(post, true).querySelector(".acts"));
    reveal(card);
  });
  pv.replaceChildren(
    ...[
      el("div", { class: "detail-bar" }, back, views),
      detail.above.length
        ? thread([...detail.above.map((above) => ({ post: above, block: renderPost(above) })), { post, block: focus }])
        : focus,
      form,
      replies,
    ].filter(Boolean),
  );
  pv.hidden = false;
  replySize.disconnect();
  if (form) replySize.observe(form);
}

/**
 * Scrolls the post page just far enough to show everything from the top of
 * `first` to the bottom of `last`, or from the top of `first` when that is
 * more than fits: a reply opened deep in a thread shows itself and its reply
 * box, under as much of the thread as fits. The page's bottom pad is what the
 * footer, or on a phone the reply box, lies over (social.css), and a bar held
 * along its top covers that much of it.
 */
function reveal(first, last = first) {
  const box = pv.getBoundingClientRect();
  const head = pv.querySelector(":scope > .detail-bar");
  const top = head && getComputedStyle(head).position === "sticky" ? head.getBoundingClientRect().bottom : box.top;
  const bottom = box.bottom - parseFloat(getComputedStyle(pv).paddingBottom);
  const to = last.getBoundingClientRect().bottom;
  if (to <= bottom) return;
  pv.scrollTop += Math.min(first.getBoundingClientRect().top - top, to - bottom);
}

async function renderPostPage(id) {
  // Signed in, the reply box's bundle comes beside the post, so the page paints once.
  const [opened] = await Promise.all([
    send("/api/social/open", { post: id }),
    (me || readName()) && load("cp", "__compose").then((c) => (compose = c), () => {}),
  ]);
  detail = opened;
  paintDetail();
  // A post opened from another post's page starts at its own top, then shows itself.
  pv.scrollTop = 0;
  const focus = pv.querySelector(`[id="p-${detail.post.id}"]`);
  const form = pv.querySelector(":scope > .replying");
  reveal(focus, form && getComputedStyle(form).position !== "fixed" ? form : focus);
}

function closePost() {
  pv.hidden = true;
  pv.replaceChildren();
}

/** The timeline is up in #m, so a post can be laid over it, or taken off it again. */
const timelineUp = () => !!main.querySelector(":scope > .feed");

/*
 * A post's page. On a phone its reply box takes the tabs' place along the
 * bottom (social.css body.detail). The keyboard does not shrink the page:
 * iOS pans the view up over it, and the header would go off the top. While
 * it is up, the page is fitted to what the keyboard leaves and moved to where
 * the view went (body.kb), as Messenger's is (client/chat), so the box sits
 * on the keyboard. Measured against the layout's own height, which the
 * keyboard leaves alone.
 */
const view = window.visualViewport;
function fitKeyboard() {
  if (!document.body.classList.contains("detail")) return;
  const root = document.documentElement;
  const up = !!view && root.clientHeight - view.height > 120;
  document.body.classList.toggle("kb", up);
  if (up) {
    root.style.setProperty("--vvh", `${view.height}px`);
    root.style.setProperty("--vvt", `${view.offsetTop}px`);
  }
}
view?.addEventListener("resize", fitKeyboard);
view?.addEventListener("scroll", fitKeyboard);

function setDetail(on) {
  // Messenger fits the keyboard itself; only a post's page takes its own fit away.
  if (!on && document.body.classList.contains("detail")) document.body.classList.remove("kb");
  document.body.classList.toggle("detail", on);
}

/**
 * A post opened from the timeline goes over it, and Back takes it off again.
 * The timeline is not redrawn either way, so it is just as it was left:
 * scrolled where it was, a draft in the composer kept, the next page of posts
 * still armed.
 */
async function showOver(here) {
  playing?.pause();
  playing = null;
  setDetail(here.page === "post");
  if (here.page === "timeline") {
    // Its cards catch up with whatever was done on the post: a reply, a save.
    // There can be several: its own, and each one above a reply to it.
    if (detail) {
      for (const acts of main.querySelectorAll(`[data-id="${detail.post.id}"] > .post-row .acts`)) {
        acts.replaceWith(renderPost(detail.post).querySelector(".acts"));
      }
    }
    detail = null;
    closePost();
  } else {
    const loaded = progress.start();
    // The post's page is up at once, in outline, and the post fades in over it.
    pv.replaceChildren(...skDetail());
    pv.hidden = false;
    pv.scrollTop = 0;
    try {
      await renderPostPage(here.id);
    } catch (cause) {
      detail = null;
      pv.replaceChildren(el("p", { class: "err", text: cause.message }));
      pv.hidden = false;
    }
    loaded();
  }
  markNav();
}

/*
 * A post opened from the timeline: at its own address, so it can be shared,
 * reloaded and gone back from, but over the timeline (showOver) rather than in
 * its place. A press with a modifier keeps the browser's meaning: a new tab.
 */
const POST_PATH = /^\/social\/p\/[A-Za-z0-9_-]{1,32}\/?$/;
function openPost(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
  if (!link) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin || !POST_PATH.test(url.pathname)) return;
  e.preventDefault();
  // The open post's own reply count goes to its reply box.
  if (url.pathname === location.pathname) return pv.querySelector(".replying textarea")?.focus();
  history.pushState({ over: true }, "", url.pathname);
  show();
}
main.addEventListener("click", (e) => timelineUp() && openPost(e));
// A post in a post's page (the thread above it, a reply under it) opens in its place, and Back comes back.
pv.addEventListener("click", openPost);

/**
 * The composer, its own bundle (client/compose). show() asks for it beside the
 * posts when it remembers someone signed in, so it is already here and the
 * page paints once; otherwise it takes this box's place when it comes.
 */
function composer() {
  if (!me && !readName()) return null;
  // As tall as the composer, so the posts under it stay where they are when
  // it comes. Its insides hide on a phone (social.css), as the composer's do.
  return skl("composer", el("div", { class: "compose-top", style: "height:87.5px" }, bar("40px", 40, 6), bar("40%", 16, 16)));
}

/** Once the timeline's answer says who is signed in: the composer in its placeholder's place, or, signed out after all, neither. */
function fillComposer() {
  const box = main.querySelector(":scope > .composer.skl");
  if (!box) return;
  if (!me) return box.remove();
  load("cp", "__compose").then((c) => box.isConnected && me && box.replaceWith(c.composer(kit)), () => {});
}

/**
 * The timeline's filters, in order: [key, label, icon], then the label and
 * icon while on, where those change. The first two are the signed-in
 * person's own, so signed out they show as off and ask to log in.
 */
const FILTERS = [
  ["friends", "All", "ic-home", "Friends", "ic-social"],
  ["saved", "Saved", "ic-save"],
  ["images", "Images", "ic-image"],
  ["audio", "Audio", "ic-audio"],
];
/** Remembered on this device. The server filters, so every page scrolled to is already filtered. */
const shown = { friends: false, saved: false, images: true, audio: true };
try {
  Object.assign(shown, JSON.parse(localStorage.getItem("ug.feed")));
} catch {
  // Nothing kept, or no storage: the whole timeline.
}

/** Signed out, the server ignores friends and saved, so the stored choice can go as it is. */
function feedQuery() {
  return FILTERS.map(([key]) => `${key}=${+shown[key]}`).join("&");
}

let feedGen = 0;
let feedNext = null;
let feedBusy = false;
let moreObserver = null;

function stopMore() {
  feedGen += 1;
  feedNext = null;
  feedBusy = false;
  if (moreObserver) moreObserver.disconnect();
  moreObserver = null;
}

function armMore(gen) {
  if (moreObserver) moreObserver.disconnect();
  moreObserver = null;
  const sentinel = main.querySelector(".more");
  if (!feedNext || !sentinel) return;
  moreObserver = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) loadMore(gen);
  }, { root: main, rootMargin: "600px" });
  moreObserver.observe(sentinel);
}

/**
 * The next page of the timeline. A failure keeps the cursor and the observer,
 * so scrolling back to the end tries again.
 */
async function loadMore(gen) {
  if (gen !== feedGen || feedBusy || !feedNext) return;
  feedBusy = true;
  const sentinel = main.querySelector(".more");
  try {
    const data = await pull(
      `/api/social/timeline?before=${feedNext.at}&id=${encodeURIComponent(feedNext.id)}&${feedQuery()}`,
    );
    if (gen !== feedGen) return;
    sentinel.replaceChildren();
    const seen = new Set([...main.querySelectorAll("article.post[id]")].map((node) => node.id));
    for (const post of data.posts) {
      if (seen.has(`p-${post.id}`)) continue;
      const card = entry(post);
      card.classList.add("fi");
      sentinel.before(card);
    }
    feedNext = data.next || null;
    if (!feedNext) sentinel.remove();
    armMore(gen);
  } catch (cause) {
    if (gen === feedGen) sentinel.replaceChildren(el("p", { class: "err", text: cause.message }));
  } finally {
    if (gen === feedGen) feedBusy = false;
  }
}

/** Wide screens only. A phone has no side columns, so it loads neither the rail nor its data. */
const WIDE = matchMedia("(min-width: 901px)");

/**
 * The right column of the timeline, and of a post opened from it, so the post
 * stays in the column it was read in: the rail, a bundle of its own that asks
 * for its own data (client/rail).
 */
function railSide() {
  useSide(false);
  if (!WIDE.matches) return;
  useSide(true);
  $("side").replaceChildren(skRail());
  load("rl", "__rail").then((rail) => rail.mount(kit), () => $("side").replaceChildren());
}
WIDE.addEventListener("change", () => document.body.classList.contains("tl") && railSide());

/** Whose $UTCC the tab column is showing, and the latest ask for it, so a late answer for someone else is dropped. */
let balanceOf = "";
let balanceRun = 0;

/**
 * The account's $UTCC, under the tabs. Wide screens only, as the rail is: on a
 * phone the tabs are the bottom bar, with no room under them, so it is not even
 * asked for there. A failed read keeps the last figure, or shows none.
 */
function showBalance(again = false) {
  const owner = me?.address || "";
  if (owner !== balanceOf) {
    balanceOf = owner;
    balanceRun++;
    $("bal").hidden = true;
  } else if (!again) return;
  if (!owner || !WIDE.matches) return;
  const run = ++balanceRun;
  send("/api/balances", { owner, mint: UTCC.mint }).then(
    (data) => run === balanceRun && data.token != null && paintBalance(BigInt(data.token)),
    () => {},
  );
}

function paintBalance(units) {
  const link = $("bal");
  const text = utccText(units);
  // The logo only now, so a phone, or anyone signed out, never fetches it.
  link.href = `/wallet?t=${UTCC.mint}`;
  $("balic").src = `/icon/${UTCC.mint}`;
  $("baln").textContent = text;
  $("bals").textContent = utccShort(units);
  link.title = `${text} ${UTCC.symbol}`;
  link.hidden = false;
}

WIDE.addEventListener("change", () => showBalance(true));
// Someone may have paid you while the page was in another tab.
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && showBalance(true));

/**
 * The timeline before its posts: the composer's place, the filters (real
 * already, they need no answer) and posts in outline. Returns the feed, for
 * paintFeed to fill.
 */
function frameTimeline() {
  railSide();
  const feed = el("div", { class: "feed" }, ...many(4, skPost));
  main.replaceChildren(...[composer(), filterBar(feed), feed].filter(Boolean));
  return feed;
}

function renderTimeline(data) {
  const gen = feedGen;
  paintFeed(frameTimeline(), data, gen);
  fillComposer();
}

/** Why the timeline has nothing on it, by the filters that are on. Signed out, the server ignores friends and saved. */
function emptyFeed() {
  if (me && shown.saved)
    return nil("ic-save", "Nothing saved yet", "Press the plus on a post to keep it here for later.");
  if (me && shown.friends)
    return nil("ic-friend", "No posts from friends yet", "With Friends on, only people you've added show here. Add someone, or switch back to All.");
  if (!shown.images || !shown.audio)
    return nil("ic-social", "No posts match", "The filters above hide everything there is. Turn Images or Audio back on to see more.");
  return nil("ic-social", "No posts yet", me ? "Nobody has posted yet. Write the first one above." : "Nobody has posted yet. Log in to write the first one.");
}

/**
 * The posts, then the marker that fetches the next page; or why there are
 * none. A newer filter's answer wins.
 */
function paintFeed(feed, data, gen, error) {
  if (gen !== feedGen) return;
  feedNext = data.next || null;
  feed.removeAttribute("aria-busy");
  const cards = data.posts.map(entry);
  // The first page's ad, after the second post.
  if (data.ad) cards.splice(2, 0, adPost(data.ad));
  const none = !data.posts.length && (error ? el("p", { class: "err", text: error }) : emptyFeed());
  // Fresh posts fade in, over the outline or the ones a filter took off.
  for (const card of [...cards, none]) card && card.classList.add("fi");
  feed.replaceChildren(...[...cards, none, feedNext && el("div", { class: "more" })].filter(Boolean));
  armMore(gen);
  // Drawn before the answer said who is signed in; now it has.
  for (const paint of chips) paint();
}

/** The filter chips' painters, so the bar drawn ahead of the answer can catch up with it. */
let chips = [];

/** Toggles under the composer. A press asks again and redraws only the posts, so a draft above keeps. */
function filterBar(feed) {
  chips = [];
  return el(
    "div",
    { class: "flt", role: "group", "aria-label": "Show" },
    ...FILTERS.map(([key, text, id, onText, onId], i) => {
      const button = el("button", { type: "button" });
      const paint = () => {
        // Before the answer, whoever this browser remembers.
        const on = shown[key] && (!!(me || readName()) || i > 1);
        button.setAttribute("aria-pressed", on);
        button.innerHTML = icon((on && onId) || id);
        button.append((on && onText) || text);
      };
      paint();
      chips.push(paint);
      button.addEventListener("click", async () => {
        if (i < 2 && !me) return openAuth("login");
        shown[key] = !shown[key];
        paint();
        try {
          localStorage.setItem("ug.feed", JSON.stringify(shown));
        } catch {
          // No storage: the choice lasts as long as the page.
        }
        stopMore();
        playing?.pause();
        const gen = feedGen;
        feed.setAttribute("aria-busy", "true");
        try {
          paintFeed(feed, await pull(`/api/social/timeline?${feedQuery()}`), gen);
        } catch (cause) {
          if (gen === feedGen) paintFeed(feed, { posts: [] }, gen, cause.message);
        }
      });
      return button;
    }),
  );
}

/** Your profile as others see it: the card and the posts, nothing to edit. */
function renderProfile(data) {
  const user = data.user;
  renderSide(user);
  const posts = user.posts.length
    ? user.posts.map(entry)
    : [
        user.name === me?.name
          ? nil("ic-edit", "No posts yet", "What you post shows up here, for anyone who opens your profile.")
          : nil("ic-person", `${user.name} hasn't posted yet`, "Their posts will show up here once they write one."),
      ];
  main.replaceChildren(...posts);
}

/**
 * Advertise is its own bundle, for a wide screen: a phone has no tab for it
 * and loads none of it.
 */
async function renderAds(id) {
  useSide(false);
  if (!me) await pull("/api/social/me");
  if (!me) {
    main.replaceChildren(
      el("p", { class: "muted", text: "Log in to advertise." }),
      el("button", { type: "button", class: "go-pill", text: "Log in", onclick: () => openAuth("login") }),
    );
    return;
  }
  if (!WIDE.matches) return main.replaceChildren(el("p", { class: "muted", text: "Advertise from a computer." }));
  (await load("ad", "__ads")).mount({ ...kit, id });
}

/** The Shop is its own bundle, on a phone too: Edit profile links to it there. */
async function renderShop() {
  useSide(false);
  if (!me) await pull("/api/social/me");
  if (!me) throw new Error("Log in to shop.");
  await (await load("sh", "__shop")).mount(kit);
}

/** Stops the open Messenger, which polls while it is on screen. */
let leaveChat = null;

/** Messenger is its own bundle. */
async function renderChat() {
  if (!me) await pull("/api/social/me");
  leaveChat = (await load("ch", "__chat")).mount(kit);
}

/**
 * This file's helpers, for the bundles it fetches: each takes what it needs,
 * so none carries a copy of what is already here.
 */
const kit = {
  main,
  side: $("side"),
  me: () => me,
  pull,
  send,
  show,
  openAuth,
  face,
  thumb,
  photo,
  marks,
  ago,
  linkedText,
  LINK,
  trimUrl,
  webLink,
  searchIn,
  serp,
  memoPlayer,
  adPost,
  useSide,
  renderSide,
  load,
  drafts,
  /** `n` people's rows in outline, for a list still on its way (Messenger's). */
  skRows,
  /** The loading bar (client/js/progress.js), for a bundle's own loads: start() returns its finish. */
  progress,
};

async function show() {
  const here = route();
  if (timelineUp() && (here.page === "post" || (here.page === "timeline" && !pv.hidden))) return showOver(here);
  if (leaveChat) leaveChat();
  leaveChat = null;
  stopMore();
  playing?.pause();
  playing = null;
  for (const url of drafts.splice(0)) URL.revokeObjectURL(url);
  if (here.page !== "post") detail = null;
  document.body.classList.toggle("profile", here.page === "profile");
  document.body.classList.toggle("tl", here.page === "timeline" || here.page === "post");
  document.body.classList.toggle("ads", here.page === "ads");
  document.body.classList.toggle("newpost", here.page === "new");
  setDetail(here.page === "post");
  // The loading bar along the top, and the page in outline under it (skeleton).
  main.replaceChildren(...skeleton(here.page));
  closePost();
  const side = $("side");
  if (here.page === "post") {
    pv.replaceChildren(...skDetail());
    pv.hidden = false;
    railSide();
  }
  // A profile's card in outline, unless it is the one the server drew (src/pages.ts profileCard).
  if (here.page === "profile" && side.querySelector(".name h2")?.textContent !== here.name) {
    useSide(true);
    side.replaceChildren(skCard());
  }
  if (here.page === "chat") {
    useSide(true);
    side.replaceChildren(skFind(), skRows(4, "chats"));
  }
  const loaded = progress.start();
  try {
    if (here.page === "timeline") {
      const gen = feedGen;
      const feed = frameTimeline();
      // Remembered as signed in, the composer comes beside the posts, so they land together.
      const cp = readName() && load("cp", "__compose").catch(() => {});
      const data = await pull(`/api/social/timeline?${feedQuery()}`);
      await cp;
      paintFeed(feed, data, gen);
      fillComposer();
    } else if (here.page === "friends") {
      const [data, friends] = await Promise.all([pull("/api/social/friends"), load("fr", "__friends")]);
      friends.mount(data, kit);
    } else if (here.page === "notifications") {
      const [data, notes] = await Promise.all([pull("/api/social/notes"), load("nt", "__notes")]);
      notes.mount(data, kit);
    } else if (here.page === "edit") await (await load("ed", "__edit")).mount(kit);
    else if (here.page === "shop") await renderShop();
    else if (here.page === "profile")
      renderProfile(await pull(`/api/social/u/${here.name}`));
    else if (here.page === "post") {
      // Reached by its address: over a timeline that was never drawn.
      await renderPostPage(here.id);
    } else if (here.page === "new") {
      // The composer as a page of its own (client/compose), a phone's +.
      if (!me) await pull("/api/social/me");
      if (!me) throw new Error("Log in to post.");
      (await load("cp", "__compose")).openPage(kit);
    }
    else if (here.page === "chat") await renderChat();
    else if (here.page === "ads") await renderAds(here.id);
    else {
      renderSide(me);
      main.replaceChildren(el("p", { text: "Not found." }));
    }
  } catch (cause) {
    detail = null;
    // A post's outline would lie over the error.
    closePost();
    if ((here.page === "friends" || here.page === "notifications") && me) useSide(false);
    else renderSide(me);
    main.replaceChildren(el("p", { class: "err", text: cause.message }));
  }
  loaded();
  // After the load, not before: whether My Profile is lit depends on who `me` turned out to be.
  markNav();
}

/*
 * The header's Back (phones only) is whatever back link the page drew: a post's
 * Back, an open chat's Chats. It shows while there is one to press.
 */
const backLink = () => pv.querySelector(".back") || main.querySelector(".back");
const deep = new MutationObserver(() => document.body.classList.toggle("deep", !!backLink()));
deep.observe(main, { childList: true, subtree: true });
deep.observe(pv, { childList: true, subtree: true });
$("bk").addEventListener("click", () => backLink()?.click());

// The + opens /social/new in place (client/compose); Back, or Cancel, comes home to the timeline.
addEventListener("popstate", show);

/*
 * Pull to refresh, on the timeline: drawn down from the top, the posts load
 * again under a 2px bar along the top of the screen. The bar follows the pull,
 * creeps on while the timeline loads, fills when it has, and goes.
 */
const PULL = 80;
let pullFrom = -1;
let pulled = 0;
let refreshing = false;

const atTop = () => (pageBox()?.scrollTop ?? scrollY) <= 0;

addEventListener(
  "touchstart",
  (e) => {
    pulled = 0;
    pullFrom = !refreshing && e.touches.length === 1 && route().page === "timeline" && atTop() ? e.touches[0].clientY : -1;
  },
  { passive: true },
);

addEventListener(
  "touchmove",
  (e) => {
    if (pullFrom < 0) return;
    pulled = e.touches[0].clientY - pullFrom;
    // Up to a third of the way while pulling; the rest is the load's.
    if (pulled > 8 && atTop()) progress.pull((Math.min(pulled, PULL) / PULL) * 33);
  },
  { passive: true },
);

addEventListener("touchend", async () => {
  if (pullFrom < 0) return;
  pullFrom = -1;
  if (pulled <= 8) return;
  if (pulled < PULL) return progress.cancel();
  refreshing = true;
  try {
    const data = await progress.during(pull(`/api/social/timeline?${feedQuery()}`));
    if (route().page === "timeline") {
      stopMore();
      renderTimeline(data);
    }
  } catch {
    // Offline or failed: client/offline says so; the posts on screen stay.
  }
  refreshing = false;
});

/*
 * The feed is the page's one scroll box, so a wheel anywhere on the page moves
 * it: over the header, the tabs, the rail, the footer, or the margins past
 * them, not only over the column. The document does not scroll, so without
 * this those wheels would go nowhere.
 *
 * The browser keeps a wheel over the feed itself, over anything laid on top of
 * the page (a sheet, a dialog), and over a box that can still scroll that way
 * on its own, such as a long rail. A gesture is decided where it starts and
 * keeps that owner, momentum included, as the browser's own scrolling does.
 */
const SCROLLS = /auto|scroll/;
/**
 * A post open over the timeline (#pv), else #m, or on a phone-width profile
 * #mn, which holds the card and the posts together. Messenger has none.
 */
const pageBox = () =>
  [pv, main, $("mn")].find((box) => !box.hidden && SCROLLS.test(getComputedStyle(box).overflowY));

function wheelIsNative(e) {
  const t = e.target;
  if (!(t instanceof Element) || main.contains(t) || pv.contains(t)) return true;
  if (t !== document.body && t !== document.documentElement && !t.closest("#chrome, #mn, #ft")) return true;
  for (let n = t; n && n !== document.body; n = n.parentElement) {
    if (!SCROLLS.test(getComputedStyle(n).overflowY)) continue;
    if (e.deltaY < 0 ? n.scrollTop > 0 : n.scrollTop + n.clientHeight < n.scrollHeight - 1) return true;
  }
  return false;
}

let wheelAt = -Infinity;
let wheelNative = true;
addEventListener(
  "wheel",
  (e) => {
    // A pinch on a trackpad is a ctrl-wheel: that zooms, it does not scroll.
    if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (e.timeStamp - wheelAt > 150) wheelNative = wheelIsNative(e);
    wheelAt = e.timeStamp;
    const box = pageBox();
    if (wheelNative || e.defaultPrevented || !box || box.contains(/** @type {Node} */ (e.target))) return;
    const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? box.clientHeight : 1;
    box.scrollBy(0, e.deltaY * unit);
  },
  { passive: true },
);

$("in").addEventListener("click", (e) => {
  e.preventDefault();
  openAuth("login");
});
// Until the server answers, the remembered name points My Profile at the right page.
if (readName()) $("me").href = `/social/u/${readName()}`;
// Signed out, My Profile is still there; it asks you to log in. So do Friends,
// Messenger, Notifications and Advertise, which have nothing to show anyone
// signed out, and go on to their page once you have.
$("me").addEventListener("click", (e) => {
  if (me || readName()) return;
  e.preventDefault();
  openAuth("login");
});
for (const tab of document.querySelectorAll('#tb [data-nav="friends"], #tb [data-nav="chat"], #tb [data-nav="notifications"], #tb [data-nav="ads"], #tb [data-nav="shop"]')) {
  tab.addEventListener("click", (e) => {
    if (me || readName()) return;
    e.preventDefault();
    openAuth("login", /** @type {HTMLAnchorElement} */ (tab).pathname);
  });
}
/**
 * The account picker (js/accounts.js). Another account starts Social again,
 * so nothing drawn for the last one stays, Messenger's key in tab memory
 * least of all: on My Profile at the new account's own profile, on any other
 * tab at that tab's front page. Signed out, Social is not yours to stay on
 * (src/server.ts): home, as the wallet goes.
 */
function accounts() {
  return openAccounts({
    onSwitch: (name) => {
      const { page } = route();
      const own = page === "edit" || (page === "profile" && route().name === me?.name);
      const tab = document.querySelector("#tb a.on");
      location.assign(own && name ? `/social/u/${name}` : tab && !own ? /** @type {HTMLAnchorElement} */ (tab).pathname : "/social");
    },
  });
}
$("out").addEventListener("click", (e) => busy(/** @type {HTMLElement} */ (e.currentTarget), accounts));

// A long press on My Profile opens the picker, as iOS apps do with their
// profile tab. The tap that ends the press is not a visit to the profile.
{
  const tab = $("me");
  let timer = 0;
  let held = false;
  const stop = () => clearTimeout(timer);
  tab.addEventListener("pointerdown", (e) => {
    held = false;
    if (e.button !== 0 || !(me || readName())) return;
    timer = setTimeout(() => {
      held = true;
      navigator.vibrate?.(10);
      accounts();
    }, 450);
  });
  for (const type of ["pointerup", "pointerleave", "pointercancel"]) tab.addEventListener(type, stop);
  tab.addEventListener("contextmenu", (e) => (me || readName()) && e.preventDefault());
  tab.addEventListener("click", (e) => {
    if (!held) return;
    held = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

// Saved was a page before it was a filter. An old link lands on the timeline with Saved on.
if (route().page === "saved") {
  shown.saved = true;
  history.replaceState(null, "", "/social");
}
// Not applyMe(null): the header came signed in or out with the page, and the
// remembered name agrees with it. Only a copy kept offline can be behind.
paintAccount(!!readName());
show();
noZoom();
mountPwa();
