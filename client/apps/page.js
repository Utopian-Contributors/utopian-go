/**
 * What Cow Trader's and Packages' own pages share: the header's account
 * buttons, the service worker (alerts need it), and who is signed in.
 */
import { plainSwap } from "../js/plainswap.js";
import { noStickyHover } from "../js/hover.js";
import { loginPath, openAccounts } from "../js/acct.js";
import { busy } from "../js/busy.js";
import { account, onName, readName } from "../js/me.js";

/** @param {string} id */
export const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

export function startPage() {
  plainSwap();
  noStickyHover();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

  const paint = () => {
    const signed = !!readName();
    $("aw").hidden = $("out").hidden = !signed;
    const login = /** @type {HTMLAnchorElement} */ ($("in"));
    login.hidden = signed;
    login.href = loginPath();
  };
  onName(paint);
  window.addEventListener("pageshow", (e) => e.persisted && paint());
  paint();
  $("out").addEventListener("click", (e) =>
    busy(/** @type {HTMLElement} */ (e.currentTarget), () => openAccounts({ onLoggedOut: () => location.reload() })),
  );
  return account();
}
