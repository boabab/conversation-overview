// ==UserScript==
// @name         Conversation Overview
// @namespace    local.conversation-overview
// @version      1.5.0
// @description  Conversation overview for ChatGPT — a native-style right-edge rail with two levels: every prompt/response EXCHANGE in the conversation (top level, always listed), and the heading SECTIONS inside the active exchange's answer (accordion: only the exchange you're reading is expanded). Click to jump. Survives ChatGPT's virtualized rendering by caching what it has seen and pre-fetching (read-only) what it hasn't. Toggle from a composer-bar icon. A second composer-bar icon hides ChatGPT's own native scroll-timeline rail (this rail supersedes it).
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @run-at       document-idle
// @grant        GM_addStyle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @noframes
// ==/UserScript==

/*
 * Conversation Overview
 * ---------------------
 * Replicates ChatGPT's native "scroll timeline" -- a column of thin horizontal
 * tick marks pinned to the right edge, with a hover popup that lists the items --
 * but with a two-level hierarchy over the conversation:
 *
 *   EXCHANGE  one user prompt + the assistant response(s) to it. Every exchange
 *             is always listed (a wide tick / a bold popup row labeled with the
 *             prompt text).
 *   SECTION   a markdown heading inside the response ("## Sub-section", ...).
 *             Accordion behavior: only the ACTIVE exchange (the one you are
 *             reading, or hovering/jumping to) shows its section ticks and rows;
 *             all other exchanges stay collapsed.
 *
 * HOVER LINKING: the rail (ticks) and the popup (rows) are one thing shown two
 * ways. Hovering a TICK highlights its paired popup ROW and scrolls the popup
 * just enough to hold that row inside a symmetric margin (SETTINGS.popupBufferRows
 * rows from whichever edge it nears), so the sections around it stay visible and
 * it's never stranded off-screen;
 * hovering a ROW highlights its paired TICK. Only the tick->row direction
 * scrolls -- the scroll-spy alone owns rail/active-row auto-scroll, so hover can
 * never oscillate against it.
 *
 * SETTINGS.sectionLevels chooses which heading levels (h1=1 ... h6=6) count as
 * sections, so you can hide the smaller sub-headings.
 *
 * VIRTUALIZATION: chatgpt.com only keeps the conversation turns near the
 * viewport mounted. Every turn always has a shell (<section
 * data-testid="conversation-turn-N" data-turn="user|assistant">), but the
 * MESSAGE CONTENT inside unmounts when scrolled far away (the shell collapses
 * to 0px height). So:
 *   - the exchange list is built from the persistent shells (always complete),
 *   - prompt labels and section lists are harvested whenever a turn is mounted
 *     and CACHED (keyed by the turn's number) -- never dropped on unmount, so
 *     the rail keeps the full hierarchy once seen (this fixes the old
 *     "the rail loses levels as I scroll" bug),
 *   - turns that have NEVER been mounted are PRE-FETCHED: the virtualization
 *     is DOM-only -- ChatGPT loads the whole conversation as JSON
 *     (/backend-api/conversation/<id>) -- so one read-only GET of that same
 *     endpoint fills the cache with every prompt label and section list up
 *     front (see section 6b). If the prefetch fails (logged out, endpoint
 *     changed), an exchange falls back to the old behavior: an italic
 *     "Prompt N ..." placeholder until you scroll near it once,
 *   - jumping into unmounted content is two-phase: scroll to the shell, wait
 *     for the content to mount, then re-aim at the target (and re-settle,
 *     because mounting neighbours shifts positions).
 *
 * If ChatGPT's OWN native rail is present, this one sits just to its LEFT so
 * the two don't overlap. By default, though, the native rail is HIDDEN outright
 * (this rail replaces it) -- a second composer-bar icon toggles that. When the
 * native rail is hidden it collapses to zero size, so the offset-left behaviour
 * simply never engages and this rail sits flush right; turn the hide off and the
 * two coexist side by side again.
 *
 * It is purely a navigation aid: it only READS -- the conversation DOM, plus
 * the same conversation JSON the page itself loads (section 6b) -- and
 * scrolls. It never sends, edits, or injects any message.
 *
 * Works across ChatGPT's layouts: the standard desktop layout (window scrolls)
 * AND the mobile-fallback layout (an inner div scrolls). It anchors on the turn
 * shells (fallback: [data-message-author-role]), detects the real scroll
 * container, and animates scrollTop itself (ChatGPT's container ignores native
 * smooth scrolling).
 *
 * Architecture:
 *   1. Tampermonkey metadata block        (above)
 *   2. Global settings                    -> SETTINGS
 *   3. Persistent state (GM storage)      -> readEnabled / setEnabled
 *   4. Site adapter definitions           -> SITE_ADAPTERS
 *   5. DOM / utility functions            -> getActiveAdapter / debounce / findScrollContainer / ...
 *   6. Exchange collection + cache        -> collectExchanges / computeSignature
 *   6b. Conversation-data prefetch        -> maybePrefetchConversation / apiKnowledgeFor
 *   7. Rail + popup building & rendering  -> ensureRail / renderRail / applyExpansion
 *   8. Scroll-spy + jumping               -> spyNow / jumpToExchange / jumpToSection
 *   9. Native-rail detection + positioning-> detectNativeRail / positionRail
 *   9c. Composer-button tooltip (shared)  -> attachTooltip (ChatGPT-native pill)
 *  10. Toggle buttons (on the composer bar)-> ensureToggleButton (rail on/off)
 *                                            + ensureHideToggleButton (hide the
 *                                            native rail) / setHideNative
 *  11. Observers & SPA route handling     -> startObserver / patchHistory
 *  12. Styling                            -> STYLE
 *  13. Script bootstrap                   -> startObserver()
 */

(function () {
  "use strict";

  // Never run in frames (belt to @noframes' suspenders) -- EXCEPT the
  // landing page's demo iframe, which deliberately loads this script into a
  // framed mock-ChatGPT page (see the DEMO seam below SETTINGS).
  if (window.top !== window.self && !window.__COR_DEMO__) return;

  /* -------------------------------------------------------------------- *
   * 2. Global settings
   * -------------------------------------------------------------------- */
  const SETTINGS = {
    minItems: 2,
    defaultEnabled: true,
    // Which markdown heading levels (h1=1 ... h6=6) inside ChatGPT's answers
    // count as SECTIONS of an exchange. Edit this to hide the smaller
    // sub-headings -- e.g. [1, 2] for top-level sections and their immediate
    // sub-sections only.
    sectionLevels: [1, 2, 3],
    // Hierarchy display: how far each deeper level is indented in the popup,
    // and how much narrower each deeper tick mark is (so nesting is visible).
    rowIndentPx: 16,
    // RAIL exchange-tick widths -- an exchange WITH sections gets the full,
    // widest/strongest bar; one with NO sections (nothing to expand) gets a
    // shorter bar, so the rail itself carries the "has sections?" cue at a
    // glance, before you ever open the popup.
    exchangeTickWidthPx: 20, // exchange WITH sections
    exchangeNoSectionTickWidthPx: 20, // exchange with NO sections
    // POPUP exchange-tick widths -- the same two-knob idea, independent of the
    // rail above (own numbers so either surface can be retuned alone). The
    // popup draws a mini exchange bar in each exchange row; the row-label
    // alignment self-adjusts to whichever of the two is widest.
    popExchangeTickWidthPx: 20, // exchange WITH sections (full-length bar)
    popExchangeNoSectionTickWidthPx: 12, // exchange with NO sections (shorter bar)
    tickBaseWidthPx: 22, // section tick at depth 0 (one step narrower applies)
    tickDepthStepPx: 5,
    tickMinWidthPx: 9,
    // Vertical spacing of the SECTION ticks. Each tick is a full-width button
    // (the click target) whose HEIGHT sets the gap between the thin bars. Deeper
    // sections use shorter buttons so their bars pack closer together vertically
    // -- saving rail space on long answers. Keyed on the section's own depth
    // (depth 0 keeps full spacing; only deeper levels compress). Exchange ticks
    // keep their own height (set in CSS).
    sectionTickHeightPx: 10, // depth-0 section tick slot height
    sectionTickHeightStepPx: 2, // px shorter per deeper section level
    sectionTickMinHeightPx: 6, // floor: bars never touch / stay clickable
    // Color of the EXCHANGE (top) level -- its ticks and the active exchange
    // row's highlight. "auto" follows the theme: near-black on light mode,
    // white on dark. Any CSS color works instead -- e.g. "#10a37f" to match
    // the section accent, or "rebeccapurple".
    exchangeColor: "auto",
    // Opacity (%) of the exchange colour used for NON-selected exchange ticks,
    // so they read as a light grey like ChatGPT's own rail while the active
    // exchange stays full-strength black/white. Lower = lighter grey. (The
    // active tick is always 100%; hover uses exchangeHoverPct below.)
    exchangeInactivePct: 24,
    // Opacity (%) of the exchange colour on HOVER -- a darker grey than the
    // resting ticks but still short of the full-black selected tick.
    exchangeHoverPct: 40,
    // Color of the SECTION level -- its ticks, the active section highlight,
    // focus outlines, the jump flash, and the composer toggle's "on" tint.
    // "auto" follows ChatGPT's OWN accent colour (Settings > General > Accent
    // color), which ChatGPT exposes as the CSS token --theme-entity-accent on
    // <html data-chat-theme="...">. It updates live when you change the accent
    // (it's a plain CSS variable, so no observer is needed) and falls back to
    // the classic ChatGPT green if that token ever goes away. The one special
    // case: ChatGPT's "Default" accent keeps --theme-entity-accent BLUE while
    // the picker shows a gray swatch, so "auto" maps the Default theme to that
    // neutral gray (--accent-default, #8f8f8f) to match the swatch. Any other
    // value pins a fixed colour instead -- e.g. "#10a37f" to force the old green.
    sectionColor: "auto",
    labelChars: 64, // cap for an exchange row's visible prompt text
    previewChars: 200, // cap for a row's aria-label
    flashDurationMs: 1500,
    rebuildDebounceMs: 200,
    minViewportWidth: 900,
    // Accordion: how long a newly-active exchange must stay active before the
    // expanded branch swaps to it (prevents thrash while flinging the scroll).
    accordionDelayMs: 220,
    // Two-phase jump into virtualized (unmounted) content. NOTE: ChatGPT only
    // mounts turn content on TRUSTED user input (a real wheel/trackpad tick)
    // near the region -- programmatic scrolling alone never mounts it. So the
    // poll waits generously: the moment the user nudges the wheel, the
    // content mounts and the pending section jump completes.
    mountWaitMs: 6000, // max wait for the target content to mount
    mountPollMs: 120,
    settleRounds: 5, // re-aim passes while neighbouring mounts shift layout
    settleTolerancePx: 8,
    // After a click-jump the selection is PINNED (see state.selLocked) and the
    // scroll-spy is suspended, so a jump that can't centre its target (top/bottom
    // exchange, clamped scroll) doesn't let the spy snap the highlight to some
    // other exchange. The pin lifts on the user's next real conversation scroll.
    // We tell our OWN jump scroll apart from a user scroll purely by timing: any
    // conversation scroll landing within this window of our last programmatic
    // scrollTop write is treated as ours (a scroll event fires ~1 frame after the
    // write, so this only needs to clear a frame or two of jank).
    postJumpGraceMs: 150,
    // Where the "reading line" sits inside the scroll viewport (fraction from
    // the top) -- the exchange/section crossing it counts as active.
    readingLine: 0.33,
    // Footprint of the tick column, used for the gutter check. The full 40px
    // is a click target (tick buttons span the rail so there are no dead
    // zones between bars), so the gutter must clear all of it.
    railWidth: 40,
    railGap: 10,
    // Distance (px) of the rail from the window's right edge when ChatGPT's own
    // native rail isn't present (the tick bars end ~4px further in, at the rail's
    // padding). Sized to leave the same right-edge gap the native rail has rather
    // than hugging the border. Bump/lower this one number to taste.
    rightInset: 22,
    // Fallback right-offset used once ChatGPT's OWN native rail is detected but
    // before it can be measured (the measured value, which fully clears it,
    // takes over and is larger). The native rail is ~36px wide at ~16px from
    // the edge.
    nativeClearance: 56,
    // Hard cap on the native-rail offset. The real native rail needs ~40-65px
    // of clearance; this ceiling guarantees that even a bad/stale measurement
    // can NEVER push our rail far enough left to land on the message column.
    // (Many of the user's conversations -- the mweb_fallback layout -- render
    // no native rail at all, so detection must be impossible to spoof; see
    // detectNativeRail.)
    nativeClearanceMaxPx: 96,
    // Conversation-data prefetch (section 6b): fill unmounted turns' prompt
    // labels + section lists from the conversation JSON ChatGPT itself loads
    // -- one read-only, same-origin GET per conversation. Without it (or
    // while it hasn't landed / has failed), a never-mounted exchange shows
    // the italic "Prompt N ..." placeholder and a sections-unknown tick until
    // scrolled near once.
    apiPrefetch: true,
    apiRetryMs: 30000, // cooldown before re-trying a failed prefetch
    // Delay before the hover popup hides (lets you move from rail into popup).
    popupHideDelayMs: 180,
    // When the popup auto-scrolls to bring a row into view (hovering a tick, or
    // following the active row while reading), keep at least this many rows on
    // the side the row approaches -- a SYMMETRIC comfort band. The row travels
    // freely between the (popupBufferRows + 1)-th row from the TOP and from the
    // BOTTOM without scrolling; only when it would cross a margin does the popup
    // scroll the minimum to hold it (2 -> 3rd from the top going up, 3rd from the
    // bottom going down). 0 = reveal flush to whichever edge (old behavior).
    popupBufferRows: 2,
    storageKey: "cor-enabled",
    // Native-rail hide: collapse ChatGPT's OWN scroll-timeline rail (this rail
    // supersedes it). Its own persisted on/off, separate from the rail toggle;
    // on by default because this rail is meant to stand in for the native one.
    hideNativeDefault: true,
    hideNativeStorageKey: "cor-hide-native",
    // ChatGPT's native scroll-timeline tick: a thin, short, fully-rounded bar
    // <button> (Tailwind h-0.5 / w-4 / rounded-full). Used both to DETECT the
    // native rail (detectNativeRail) and to HIDE it (STYLE). Our own ticks are
    // class "cor-marker" -- no Tailwind classes -- so they never match this.
    nativeTickSelector:
      'button[class*="h-0.5"][class*="rounded-full"][class*="w-4"]',
    debug: true,
  };

  // Landing-page demo seam. The project site embeds a LIVE demo
  // (docs/landing/demo.html): a mock-ChatGPT page that loads this very file
  // as a plain <script> -- the same bundled copy scripts/sync-version.py
  // keeps current -- so the demo can never drift from the shipped script.
  // That page declares itself BEFORE the script tag:
  //     window.__COR_DEMO__ = { settings: { minViewportWidth: 240, ... } };
  // The flag (a) stands in for the hostname gate in the chatgpt adapter's
  // matches() (the demo runs on the site's origin, not chatgpt.com), and
  // (b) lets the demo override SETTINGS knobs -- applied HERE, before
  // section 12 builds STYLE, so overridden values also reach the generated
  // CSS (e.g. the minViewportWidth media query). Inert everywhere else:
  // chatgpt.com never defines it, and under a userscript manager a page
  // that set it would only be restyling a rail on a page it already fully
  // controls -- nothing crosses an origin, nothing is granted.
  const DEMO =
    typeof window !== "undefined" && window.__COR_DEMO__
      ? window.__COR_DEMO__
      : null;
  if (DEMO && DEMO.settings) Object.assign(SETTINGS, DEMO.settings);

  const IDS = {
    rail: "cor-rail",
    popup: "cor-popup",
    toggleWrap: "cor-toggle-wrap",
    toggleBtn: "cor-toggle-btn",
    hideToggleBtn: "cor-hide-toggle-btn", // the eye-off native-rail hide toggle
    hideStyle: "cor-hide-native-style", // toggleable <style>: present => native rail hidden
    tooltip: "cor-tooltip", // shared ChatGPT-native-style hover tooltip for the toggles
  };
  const CLS = {
    marker: "cor-marker",
    row: "cor-row",
    active: "is-active",
    on: "is-on",
    flash: "cor-jump-flash",
  };

  /* -------------------------------------------------------------------- *
   * 3. Persistent state (GM storage) + live module state
   * -------------------------------------------------------------------- */
  const hasGM =
    typeof GM_getValue === "function" && typeof GM_setValue === "function";

  function readEnabled() {
    if (hasGM) return GM_getValue(SETTINGS.storageKey, SETTINGS.defaultEnabled);
    const raw = localStorage.getItem(SETTINGS.storageKey);
    return raw === null ? SETTINGS.defaultEnabled : raw === "true";
  }
  function writeEnabled(value) {
    if (hasGM) GM_setValue(SETTINGS.storageKey, value);
    else localStorage.setItem(SETTINGS.storageKey, String(value));
  }

  // Same read/write pattern for the independent "hide ChatGPT's native rail"
  // preference (its own storage key, so it toggles separately from the rail).
  function readHideNative() {
    if (hasGM)
      return GM_getValue(
        SETTINGS.hideNativeStorageKey,
        SETTINGS.hideNativeDefault
      );
    const raw = localStorage.getItem(SETTINGS.hideNativeStorageKey);
    return raw === null ? SETTINGS.hideNativeDefault : raw === "true";
  }
  function writeHideNative(value) {
    if (hasGM) GM_setValue(SETTINGS.hideNativeStorageKey, value);
    else localStorage.setItem(SETTINGS.hideNativeStorageKey, String(value));
  }

  const state = {
    enabled: readEnabled(),
    hideNative: readHideNative(), // hide ChatGPT's own native scroll-timeline rail
    // Render model: ordered exchanges, each { key, label, placeholder,
    // sections: [{level, depth, text}], els: [live anchor elements] }.
    exchanges: [],
    // Persistent per-conversation knowledge, keyed by exchange key. Entries
    // are NEVER removed on unmount -- only on route change or when the
    // conversation's turn list itself changes shape (edit/regenerate).
    xcache: new Map(),
    expandedIdx: -1, // which exchange's sections are shown (accordion)
    activeX: -1, // exchange under the reading line
    activeS: -1, // section under the reading line (within expandedIdx)
    pendingExpandIdx: -1,
    accordionTimer: null,
    pointerOverUi: false, // pointer inside rail/popup -> freeze the accordion
    // Set by a click-jump: pins activeX/activeS + the accordion to the clicked
    // exchange and suspends the scroll-spy, so the jump's own (possibly clamped)
    // scroll can't re-point the highlight. Lifted by the user's next real
    // conversation scroll (onConversationScroll), never by our jump scroll.
    selLocked: false,
    progScrollAt: -Infinity, // performance.now() of our last programmatic conversation scroll
    jumpSeq: 0, // invalidates an in-flight two-phase jump
    ticks: [], // tick elements + metadata, index-aligned with entries
    rows: [], // popup row elements + metadata, index-aligned with entries
    hoverIndex: -1, // tick/row pair currently lit by linked hover (-1 = none)
    stickyClick: false, // popup pinned open after clicking a new exchange row
    stickyLeft: 0, // left x-bound of the pinned popup's keep-open band
    entries: [], // flat render list: {kind:'x'|'s', xIdx, sIdx}
    signature: "",
    flashTimer: null,
    popupHideTimer: null,
    nativeSeen: false, // ChatGPT's own rail has been detected -> offset ours
    nativeClearancePx: 0, // measured right-offset to fully clear the native rail
    routeKey: location.pathname,
    railEl: null,
    popupEl: null,
    spyRaf: 0,
    scrollAnim: 0, // token: a new smooth scroll cancels the previous one
    renderDeferred: false, // a rebuild was skipped while the popup was open
    scrollerEl: null, // cached scroll container (re-derived if disconnected)
  };

  /* -------------------------------------------------------------------- *
   * 5. DOM / utility functions (declared early so the adapter can use them)
   * -------------------------------------------------------------------- */
  function log(...args) {
    if (SETTINGS.debug) console.info("[Conversation Overview]", ...args);
  }
  let lastStatus = "";
  function status(message) {
    if (message !== lastStatus) {
      lastStatus = message;
      log(message);
    }
  }
  function debounce(fn, delay) {
    let timer = null;
    return function (...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), delay);
    };
  }
  const prefersReducedMotion = () =>
    window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function normalizeText(text) {
    return (text || "").replace(/\s+/g, " ").trim();
  }

  function findScrollContainer(el) {
    let node = el && el.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      const style = getComputedStyle(node);
      const oy = style.overflowY;
      if (
        (oy === "auto" || oy === "scroll") &&
        node.scrollHeight > node.clientHeight + 4
      ) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
  }

  function measureStickyOffset() {
    let max = 0;
    document
      .querySelectorAll('header, [class*="sticky"], [data-testid*="header" i]')
      .forEach((el) => {
        const cs = getComputedStyle(el);
        if (cs.position !== "sticky" && cs.position !== "fixed") return;
        const r = el.getBoundingClientRect();
        if (
          r.top <= 1 &&
          r.height > 0 &&
          r.bottom > max &&
          r.bottom < window.innerHeight * 0.5
        ) {
          max = r.bottom;
        }
      });
    return max ? Math.ceil(max + 8) : 64;
  }

  /* -------------------------------------------------------------------- *
   * 4. Site adapter definitions
   * -------------------------------------------------------------------- */
  const HEADING_SEL = "h1, h2, h3, h4, h5, h6";
  const SHELL_SEL =
    'section[data-testid^="conversation-turn-"], article[data-testid^="conversation-turn-"]';

  const SITE_ADAPTERS = [
    {
      id: "chatgpt",
      matches: () =>
        location.hostname.includes("chatgpt.com") ||
        location.hostname.includes("chat.openai.com") ||
        // The landing-page demo replicates this adapter's DOM contract
        // (shells, roles, bubble class) on its own origin -- see the DEMO
        // seam next to SETTINGS.
        !!DEMO,

      // Group the conversation into exchanges: a user turn plus the
      // assistant turn(s) that answer it. Preferred source: the persistent
      // turn shells (they exist even for unmounted turns, so the exchange
      // list is always complete). Fallback for layouts without shells: the
      // mounted message nodes themselves.
      scanExchanges: () => {
        const root = document.querySelector("main") || document;
        const shells = Array.from(root.querySelectorAll(SHELL_SEL));
        const groups = [];
        let cur = null;

        if (shells.length) {
          for (const shell of shells) {
            const m = /conversation-turn-(\d+)/.exec(
              shell.getAttribute("data-testid") || ""
            );
            const role =
              shell.getAttribute("data-turn") ||
              (shell.querySelector('[data-message-author-role="user"]')
                ? "user"
                : "assistant");
            if (role === "user" || !cur) {
              cur = {
                key: m ? "turn-" + m[1] : "idx-" + groups.length,
                els: [shell],
                userEl: role === "user" ? shell : null,
                asstEls: role === "assistant" ? [shell] : [],
              };
              groups.push(cur);
            } else {
              cur.els.push(shell);
              if (role === "assistant") cur.asstEls.push(shell);
            }
          }
          return groups;
        }

        // Fallback: no shells -- group the message nodes directly.
        const msgs = Array.from(
          root.querySelectorAll("[data-message-author-role]")
        );
        for (const msg of msgs) {
          const role = msg.getAttribute("data-message-author-role");
          if (role === "user" || !cur) {
            cur = {
              key:
                "msg-" +
                (msg.getAttribute("data-message-id") || "i" + groups.length),
              els: [msg],
              userEl: role === "user" ? msg : null,
              asstEls: role === "assistant" ? [msg] : [],
            };
            groups.push(cur);
          } else {
            cur.els.push(msg);
            if (role === "assistant") cur.asstEls.push(msg);
          }
        }
        return groups;
      },

      // The prompt text of an exchange's user turn (null if not mounted yet).
      // It lives in one of two places: the normal message bubble
      // (.user-message-bubble-color), or -- when ChatGPT renders a long
      // prompt as a "writing block" card -- a collapsed preview
      // (button > p.line-clamp-3) while the bubble only holds a
      // "Convert to writing block" chip. Attachment file tiles are siblings
      // of both and are never candidates. The longest candidate wins, so the
      // chip text never beats the real prompt.
      readPromptText: (group) => {
        if (!group.userEl || !group.userEl.isConnected) return null;
        const roleNode = group.userEl.matches("[data-message-author-role]")
          ? group.userEl
          : group.userEl.querySelector('[data-message-author-role="user"]');
        if (!roleNode) return null;
        const candidates = [];
        roleNode
          .querySelectorAll(".user-message-bubble-color")
          .forEach((el) => candidates.push(normalizeText(el.innerText)));
        roleNode
          .querySelectorAll("button .line-clamp-3")
          .forEach((el) => candidates.push(normalizeText(el.innerText)));
        let best = "";
        for (const c of candidates) if (c.length > best.length) best = c;
        if (best) return best;
        const legacy = roleNode.querySelector(".whitespace-pre-wrap");
        if (legacy) {
          const t = normalizeText(legacy.innerText);
          if (t) return t;
        }
        return normalizeText(roleNode.innerText) || null;
      },

      // Live heading elements of an exchange's answer, at the allowed levels.
      // Used both for harvesting (into the cache) and for jump targets --
      // MUST apply identical filtering so indices stay aligned.
      readHeadings: (group) => {
        const allow = new Set(SETTINGS.sectionLevels);
        const out = [];
        for (const el of group.els) {
          if (!el.isConnected) continue;
          const msgs = el.matches('[data-message-author-role="assistant"]')
            ? [el]
            : el.querySelectorAll('[data-message-author-role="assistant"]');
          msgs.forEach((msg) => {
            msg.querySelectorAll(HEADING_SEL).forEach((h) => {
              const level = parseInt(h.tagName.slice(1), 10);
              if (!allow.has(level)) return;
              // textContent, not innerText: this runs on every scroll frame
              // (scroll-spy) and innerText forces a layout pass per heading.
              if (!normalizeText(h.textContent)) return;
              out.push(h);
            });
          });
        }
        return out;
      },

      // Whether the exchange's answer content is FULLY mounted: every
      // assistant turn shell of the group has its message rendered. This
      // guards the cache -- harvesting a partially-mounted exchange would
      // overwrite a complete cached section list with a truncated one.
      answerFullyMounted: (group) =>
        group.asstEls.length > 0 &&
        group.asstEls.every(
          (el) =>
            el.isConnected &&
            (el.matches('[data-message-author-role="assistant"]') ||
              el.querySelector('[data-message-author-role="assistant"]'))
        ),

      findComposerToolbar: () =>
        document.querySelector('form [class*="grid-area:trailing"]') ||
        document.querySelector('[class*="grid-area:trailing"]') ||
        document.querySelector('form [class*="grid-area:leading"]') ||
        document.querySelector('[class*="grid-area:leading"]') ||
        null,

      findComposerForm: () => {
        const anchor =
          document.querySelector('button[data-testid="composer-plus-btn"]') ||
          document.querySelector('button[data-testid="send-button"]') ||
          document.querySelector("main form button") ||
          document.querySelector("form button");
        return (
          (anchor && anchor.closest("form")) ||
          document.querySelector("main form")
        );
      },

      // Right edge of the MESSAGE column (for the gutter check). Measured
      // from a message node, never from a turn shell -- the shells span the
      // full window width, which would always read as "no room".
      getColumnRight: (exchanges) => {
        for (const x of exchanges) {
          for (const el of x.els) {
            if (!el.isConnected) continue;
            const msg = el.matches("[data-message-author-role]")
              ? el
              : el.querySelector("[data-message-author-role]");
            if (!msg) continue;
            const r = msg.getBoundingClientRect();
            if (r.width) return r.right;
          }
        }
        return 0;
      },
    },
  ];

  function getActiveAdapter() {
    return (
      SITE_ADAPTERS.find((adapter) => {
        try {
          return adapter.matches();
        } catch (_) {
          return false;
        }
      }) || null
    );
  }

  /* -------------------------------------------------------------------- *
   * 6. Exchange collection + cache + signature
   * -------------------------------------------------------------------- */
  // Scan the DOM, merge what is currently mounted into the cache, and return
  // the ordered render model. Cached knowledge (labels, section lists) is
  // kept for unmounted exchanges -- that is the whole point.
  function collectExchanges(adapter) {
    let groups;
    try {
      groups = adapter.scanExchanges() || [];
    } catch (e) {
      log("scanExchanges failed", e);
      return [];
    }

    // If the turn list itself changed shape (message edited away, branch
    // switched), drop cache entries whose key no longer exists.
    if (groups.length) {
      const liveKeys = new Set(groups.map((g) => g.key));
      for (const key of state.xcache.keys()) {
        if (!liveKeys.has(key)) state.xcache.delete(key);
      }
    }

    return groups.map((group, order) => {
      let cached = state.xcache.get(group.key);
      if (!cached) {
        cached = { label: "", seenPrompt: false, seenAnswer: false, sections: [] };
        state.xcache.set(group.key, cached);
      }

      // Harvest whatever is mounted right now (replaces stale knowledge --
      // a regenerated answer or edited prompt gets re-read on sight).
      // Detect content replacement under a reused positional key (edit /
      // regenerate / branch switch keeps "turn-N" but swaps the message): if
      // the user turn's message id changed since the last harvest, the
      // cached knowledge belongs to another message -- reset it.
      const uidNode =
        group.userEl &&
        group.userEl.isConnected &&
        (group.userEl.matches("[data-message-id]")
          ? group.userEl
          : group.userEl.querySelector("[data-message-id]"));
      const uid = uidNode ? uidNode.getAttribute("data-message-id") : null;
      if (uid && cached.uid && cached.uid !== uid) {
        cached.label = "";
        cached.seenPrompt = false;
        cached.seenAnswer = false;
        cached.sections = [];
      }
      if (uid) cached.uid = uid;

      const prompt = adapter.readPromptText(group);
      if (prompt) {
        cached.label = prompt;
        cached.seenPrompt = true;
      }
      if (adapter.answerFullyMounted(group)) {
        const list = adapter.readHeadings(group).map((h) => ({
          level: parseInt(h.tagName.slice(1), 10),
          text: normalizeText(h.textContent),
        }));
        assignSectionDepths(list);
        cached.sections = list;
        cached.seenAnswer = true;
        // No fallback label from the answer's first heading: it reads as if
        // it were the prompt (e.g. an exchange labeled "id" because the
        // answer's first section is "id"). The honest italic "Prompt N"
        // placeholder stays until the prompt mounts once.
      }

      // Prefetched conversation JSON (section 6b) fills whatever the DOM
      // harvest hasn't provided yet -- the DOM always wins: API data only
      // lands where seenPrompt/seenAnswer is still false, so a mounted turn's
      // real text can never be overwritten by the (markdown-parsed) copy.
      const apiX = apiKnowledgeFor(order, groups.length, cached);
      if (apiX) {
        if (!cached.seenPrompt && !cached.label && apiX.prompt) {
          cached.label = apiX.prompt;
        }
        if (!cached.seenAnswer && !cached.sections.length) {
          cached.sections = apiX.sections;
        }
      }

      return {
        key: group.key,
        els: group.els,
        userEl: group.userEl,
        order,
        label: cached.label,
        placeholder: !cached.label,
        sections: cached.sections,
      };
    });
  }

  function computeSignature(exchanges) {
    return (
      state.routeKey +
      "@" +
      state.expandedIdx +
      "#" +
      exchanges
        .map(
          (x) =>
            x.key +
            ":" +
            x.label.length +
            ":" +
            x.label.slice(0, 16) +
            ":" +
            x.sections.map((s) => s.depth + "." + s.text.length).join(",")
        )
        .join("|")
    );
  }

  // depth = rank of a heading's level among the levels present in THIS
  // exchange, so indentation stays compact whether the answer starts at h1 or
  // h2. Shared by the DOM harvest and the API prefetch (section 6b) -- both
  // must rank identically, since either may fill the cache first.
  function assignSectionDepths(list) {
    const present = [...new Set(list.map((s) => s.level))].sort(
      (a, b) => a - b
    );
    const rank = new Map(present.map((lv, i) => [lv, i]));
    list.forEach((s) => (s.depth = rank.get(s.level)));
  }

  /* -------------------------------------------------------------------- *
   * 6b. Conversation-data prefetch (labels + sections for unmounted turns)
   * -------------------------------------------------------------------- */
  // ChatGPT's virtualization is DOM-only: the client loads the WHOLE
  // conversation as JSON up front (GET /backend-api/conversation/<id>) and
  // only mounts the turns near the viewport. So the prompt texts and answer
  // headings of never-mounted turns -- which the DOM harvest can't see -- are
  // available read-only from the same endpoint the page itself uses. One GET
  // per conversation (plus one GET /api/auth/session for the bearer token,
  // cached) fills the cache, so the popup shows real labels instead of
  // "Prompt N ..." and every exchange tick gets its true has-sections width
  // before anything is scrolled near.
  //
  // Trust model -- this is a HINT layer only:
  //   - The DOM harvest always wins: API data fills only fields the DOM has
  //     not provided yet (no seenPrompt / seenAnswer).
  //   - It applies only while the API exchange list aligns 1:1 with the turn
  //     shells (same count), and any uid contradiction on a mounted turn
  //     drops the whole knowledge blob (apiKnowledgeFor) -- a misaligned
  //     label is worse than a placeholder.
  //   - Headings are parsed from the raw markdown (ATX only, code fences
  //     skipped, inline markup stripped), which can differ from the rendered
  //     DOM in exotic answers; the harvest corrects that on first mount, and
  //     section jumps re-resolve against the live DOM anyway (jumpToSection
  //     falls back to the index when texts disagree).
  //   - Failures (logged out, endpoint changed, non-/c/ routes) are silent:
  //     the placeholders simply stay, exactly as before this layer existed.
  // Still purely read-only: same-origin GETs of the user's own conversation.
  // Nothing is ever sent, edited, or injected.
  const apiState = {
    token: null,
    tokenAt: -Infinity, // performance.now() when the token was fetched
    knowledge: null, // { id, groups: [{uid, prompt, sections}] } for THIS route
    perConvo: new Map(), // id -> "pending" | { groups } | failedAt (ms)
  };

  function convoIdFromPath() {
    const m = /\/c\/([0-9a-f-]{8,})/i.exec(location.pathname);
    return m ? m[1] : null;
  }

  async function fetchAccessToken() {
    // Session tokens live for hours; re-read occasionally, and on 401 (which
    // clears the cached one) the next attempt fetches a fresh token.
    if (apiState.token && performance.now() - apiState.tokenAt < 10 * 60 * 1000)
      return apiState.token;
    const res = await fetch("/api/auth/session", { credentials: "include" });
    if (!res.ok) throw new Error("session HTTP " + res.status);
    const data = await res.json();
    if (!data || !data.accessToken)
      throw new Error("no access token (logged out?)");
    apiState.token = data.accessToken;
    apiState.tokenAt = performance.now();
    return apiState.token;
  }

  async function fetchConversationGroups(id) {
    const token = await fetchAccessToken();
    const res = await fetch("/backend-api/conversation/" + id, {
      credentials: "include",
      headers: { Authorization: "Bearer " + token },
    });
    if (res.status === 401 || res.status === 403) apiState.token = null;
    if (!res.ok) throw new Error("conversation HTTP " + res.status);
    return groupApiMessages(linearizeConversation(await res.json()));
  }

  // The conversation JSON is a TREE (edits/regenerations branch); the branch
  // ChatGPT displays is the parent chain of current_node. Walk it root-ward,
  // reverse, and keep only the messages that render as chat turns.
  function linearizeConversation(data) {
    const mapping = data && data.mapping;
    if (!mapping) return [];
    const chain = [];
    let node = data.current_node ? mapping[data.current_node] : null;
    for (let hops = 0; node && hops < 10000; hops++) {
      chain.push(node);
      node = node.parent ? mapping[node.parent] : null;
    }
    chain.reverse();
    const out = [];
    for (const n of chain) {
      const msg = n.message;
      if (!msg || !msg.author) continue;
      const role = msg.author.role;
      if (role !== "user" && role !== "assistant") continue; // system / tool
      if (msg.recipient && msg.recipient !== "all") continue; // tool calls
      if (msg.metadata && msg.metadata.is_visually_hidden_from_conversation)
        continue; // custom-instruction / context payloads
      out.push({ id: msg.id, role, text: apiMessageText(msg) });
    }
    return out;
  }

  // The user-visible markdown of a message. Only plain text parts count --
  // images, tool payloads, reasoning etc. carry no text the DOM would render
  // as the bubble / answer body.
  function apiMessageText(msg) {
    const c = msg.content;
    if (!c) return "";
    if (c.content_type === "text" || c.content_type === "multimodal_text") {
      return (c.parts || [])
        .filter((p) => typeof p === "string")
        .join("\n\n")
        .trim();
    }
    return "";
  }

  // Group the linear messages into exchanges EXACTLY like scanExchanges
  // groups the turn shells: a user message starts a new exchange; assistant
  // messages attach to the current one (or start a leading assistant-only
  // exchange). Index i here must mean the same exchange as index i there --
  // that positional identity is what lets the knowledge fill the cache.
  function groupApiMessages(msgs) {
    const groups = [];
    let cur = null;
    for (const m of msgs) {
      if (m.role === "user" || !cur) {
        cur = {
          uid: m.role === "user" ? m.id : null,
          prompt: m.role === "user" ? normalizeText(m.text) : "",
          answerMd: m.role === "assistant" ? [m.text] : [],
        };
        groups.push(cur);
      } else {
        cur.answerMd.push(m.text);
      }
    }
    return groups.map((g) => ({
      uid: g.uid,
      prompt: g.prompt,
      sections: sectionsFromMarkdown(g.answerMd.join("\n\n")),
    }));
  }

  // ATX headings ("## Title") at the allowed levels, skipping fenced code
  // blocks (``` / ~~~) so a "# comment" inside code never becomes a section,
  // with common inline markup stripped so the text matches what the DOM will
  // render. Setext headings ("Title" underlined with ===/---) are deliberately
  // ignored -- ChatGPT's models emit ATX.
  function sectionsFromMarkdown(md) {
    const allow = new Set(SETTINGS.sectionLevels);
    const list = [];
    let fence = null; // the marker char that opened the current code fence
    for (const line of md.split("\n")) {
      const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (f) {
        if (!fence) fence = f[1][0];
        else if (f[1][0] === fence) fence = null;
        continue;
      }
      if (fence) continue;
      const h = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
      if (!h) continue;
      const level = h[1].length;
      if (!allow.has(level)) continue;
      const text = stripInlineMarkdown(h[2]);
      if (text) list.push({ level, text });
    }
    assignSectionDepths(list);
    return list;
  }

  function stripInlineMarkdown(s) {
    return normalizeText(
      s
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1") // images -> alt text
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // links -> link text
        .replace(/`+/g, "") // code spans: drop the backticks
        .replace(/(\*\*|__)(.+?)\1/g, "$2") // bold
        .replace(/(\*|_)(.+?)\1/g, "$2") // italic
    );
  }

  // The prefetched knowledge for exchange `order` -- or null when there is
  // none, it doesn't line up, or it proves wrong. Alignment is positional
  // (exchange i <-> group i), valid only while the counts agree (a growing
  // conversation simply stops using the knowledge; every new turn is mounted
  // and harvested anyway). Wherever the DOM has already identified the user
  // message (cached.uid), the ids must agree: ONE contradiction means the
  // whole mapping is wrong (branch switched / turns edited since the fetch),
  // so the blob is dropped and the failure cooldown keeps it from being
  // re-adopted until a fresh fetch.
  function apiKnowledgeFor(order, domCount, cached) {
    const know = apiState.knowledge;
    if (!know || know.groups.length !== domCount) return null;
    const g = know.groups[order];
    if (!g) return null;
    if (cached.uid && g.uid && cached.uid !== g.uid) {
      apiState.perConvo.set(know.id, performance.now());
      apiState.knowledge = null;
      log("prefetched data misaligned (uid mismatch) -> dropped");
      return null;
    }
    return g;
  }

  // Kick off (at most) one prefetch per conversation. Called from tick(), so
  // it re-evaluates as the DOM changes: it no-ops once knowledge is loaded,
  // while a fetch is in flight, during a failure cooldown, or when the DOM
  // harvest has already seen everything.
  function maybePrefetchConversation() {
    if (!SETTINGS.apiPrefetch || !state.enabled) return;
    const id = convoIdFromPath();
    if (!id) return;
    if (apiState.knowledge && apiState.knowledge.id === id) return;

    const prev = apiState.perConvo.get(id);
    if (prev === "pending") return;
    if (prev && prev.groups) {
      // Visited earlier this session -- reuse without another request. (If
      // the conversation has grown since, the count check in apiKnowledgeFor
      // just ignores it -- new turns get mounted and harvested normally.)
      apiState.knowledge = { id, groups: prev.groups };
      rerenderWithKnowledge(id);
      return;
    }
    if (
      typeof prev === "number" &&
      performance.now() - prev < SETTINGS.apiRetryMs
    )
      return;

    // Only worth a request while something is actually unknown.
    let need = false;
    for (const c of state.xcache.values()) {
      if (!c.seenPrompt || !c.seenAnswer) {
        need = true;
        break;
      }
    }
    if (!need) return;

    apiState.perConvo.set(id, "pending");
    fetchConversationGroups(id).then(
      (groups) => {
        apiState.perConvo.set(id, { groups });
        apiState.knowledge = { id, groups };
        log("conversation data prefetched:", groups.length, "exchanges");
        rerenderWithKnowledge(id);
      },
      (err) => {
        apiState.perConvo.set(id, performance.now());
        log("conversation prefetch failed (placeholders stay)", err);
      }
    );
  }

  // The fetch lands asynchronously: repaint (collectExchanges pulls the new
  // knowledge into the cache) unless the user has since left the conversation.
  function rerenderWithKnowledge(id) {
    if (convoIdFromPath() !== id || !state.enabled) return;
    const adapter = getActiveAdapter();
    if (!adapter) return;
    renderRail(adapter);
    spyNow(adapter);
  }

  /* -------------------------------------------------------------------- *
   * 7. Rail + popup building & rendering
   * -------------------------------------------------------------------- */
  function ensureRail() {
    let rail = document.getElementById(IDS.rail);
    if (!rail) {
      rail = document.createElement("nav");
      rail.id = IDS.rail;
      rail.setAttribute("aria-label", "Conversation exchanges and sections");
      rail.addEventListener("mouseenter", () => {
        state.pointerOverUi = true;
        showPopup();
      });
      rail.addEventListener("mouseleave", () => {
        state.pointerOverUi = false;
        if (!state.stickyClick) scheduleHidePopup();
      });
      document.body.appendChild(rail);
    }
    let popup = document.getElementById(IDS.popup);
    if (!popup) {
      popup = document.createElement("div");
      popup.id = IDS.popup;
      popup.setAttribute("role", "menu");
      popup.hidden = true;
      popup.addEventListener("mouseenter", () => {
        state.pointerOverUi = true;
        cancelHidePopup();
      });
      popup.addEventListener("mouseleave", () => {
        state.pointerOverUi = false;
        if (!state.stickyClick) scheduleHidePopup();
      });
      document.body.appendChild(popup);
    }
    state.railEl = rail;
    state.popupEl = popup;
    return rail;
  }

  function cancelHidePopup() {
    clearTimeout(state.popupHideTimer);
  }
  function scheduleHidePopup(delay) {
    clearTimeout(state.popupHideTimer);
    state.popupHideTimer = setTimeout(
      hidePopupAndFlush,
      typeof delay === "number" ? delay : SETTINGS.popupHideDelayMs
    );
  }
  // End a sticky-click pin and dismiss. Also clears pointerOverUi: when the
  // pinned popup re-centred off a stationary pointer, the browser may not have
  // fired mouseleave, leaving pointerOverUi stranded true (which would keep
  // uiHot() true and defer rebuilds after the popup is gone) -- so normalize it
  // here on the way out.
  function endStickyClick() {
    state.stickyClick = false;
    state.pointerOverUi = false;
    scheduleHidePopup();
  }
  // While the pointer is inside the rail/popup -- or the popup is still
  // showing (including the rail->popup transit gap, which fires mouseleave
  // before mouseenter) -- structural changes are frozen so rows never shift
  // under the cursor.
  function uiHot() {
    return state.pointerOverUi || (state.popupEl && !state.popupEl.hidden);
  }
  function hidePopup() {
    state.stickyClick = false; // any pin ends when the popup closes
    if (state.popupEl) state.popupEl.hidden = true;
  }
  // Hide, then run whatever was deferred while the popup was open: a skipped
  // rebuild first, then a pending accordion swap. Only the hide TIMER calls
  // this -- render/visibility internals use the plain hidePopup, which must
  // never re-enter renderRail.
  function hidePopupAndFlush() {
    hidePopup();
    if (state.renderDeferred) {
      state.renderDeferred = false;
      state.signature = ""; // the skipped rebuild left it stale on purpose
      const adapter = getActiveAdapter();
      if (adapter) renderRail(adapter, true);
    }
    applyPendingExpansion();
  }

  function showPopup() {
    cancelHidePopup();
    const popup = state.popupEl;
    const rail = state.railEl;
    if (!popup || !rail || !state.entries.length || rail.style.display === "none")
      return;
    // showPopup runs on EVERY tick mouseenter, not just the first. Anchor the
    // popup to the active (reading-position) row ONLY when it first opens.
    // Re-running it on each hover would yank the popup back to the active row
    // every time and override the hovered-row scroll (revealRowInPopup), forcing
    // the list around even when the hovered row is already comfortably in view --
    // the "it keeps force-scrolling" bug. The reading-position follow still runs
    // while the popup stays open, but from refreshHighlights -- i.e. only when
    // the conversation actually scrolls and the active row genuinely changes.
    const wasHidden = popup.hidden;
    popup.hidden = false;
    const pr = popup.getBoundingClientRect();
    const rr = rail.getBoundingClientRect();
    let top = rr.top + rr.height / 2 - pr.height / 2;
    top = Math.max(8, Math.min(top, window.innerHeight - pr.height - 8));
    // Grow leftward: pin the popup's right edge just left of the rail.
    const right = Math.max(8, window.innerWidth - rr.left + 8);
    popup.style.top = `${Math.round(top)}px`;
    popup.style.right = `${Math.round(right)}px`;
    popup.style.left = "auto";
    if (wasHidden) scrollActiveRowIntoView();
  }

  function scrollActiveRowIntoView() {
    if (!state.popupEl || state.popupEl.hidden) return;
    const idx = entryIndexFor(state.activeX, state.activeS);
    const row = idx >= 0 ? state.rows[idx] : null;
    if (row) revealRowInPopup(row);
  }

  // Keep `row` inside a SYMMETRIC margin in the popup: it may sit anywhere
  // between SETTINGS.popupBufferRows rows from the TOP and the same margin from
  // the BOTTOM without any scroll. Only when it would cross a margin do we scroll
  // the MINIMUM to restore it -- so going up it settles at the (buffer+1)-th row
  // from the top, going down at the (buffer+1)-th from the bottom, and small
  // moves inside the band don't scroll at all. Only ever writes the popup's own
  // scrollTop -- never scrollIntoView -- so it can't nudge the page; the browser
  // clamps at the list's start/end. offsetTop/offsetHeight are measured against
  // the popup (its position:fixed makes it the offsetParent of the rows), valid
  // only while the popup is shown -- both callers guarantee that. If the buffer
  // is so large the band collapses (popup shorter than 2*gap + row), the top
  // margin wins (harmless -- it just anchors near the top).
  function revealRowInPopup(row) {
    const popup = state.popupEl;
    if (!popup || !row) return;
    const gap = Math.max(0, SETTINGS.popupBufferRows) * row.offsetHeight;
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    const viewTop = popup.scrollTop;
    const viewBottom = viewTop + popup.clientHeight;
    if (top - gap < viewTop) {
      popup.scrollTop = Math.max(0, top - gap); // nearing the top margin -> pull down
    } else if (bottom + gap > viewBottom) {
      popup.scrollTop = bottom + gap - popup.clientHeight; // nearing the bottom -> push up
    }
    // else: comfortably inside the band -> leave the scroll where it is
  }

  function buildAria(prefix, text, ordinal) {
    const t =
      text.length <= SETTINGS.previewChars
        ? text
        : text.slice(0, SETTINGS.previewChars).trimEnd() + "…";
    return `${prefix}: ${t || "exchange " + ordinal}`;
  }

  function displayLabel(x) {
    if (x.placeholder) return `Prompt ${x.order + 1} …`;
    const t = x.label;
    return t.length <= SETTINGS.labelChars
      ? t
      : t.slice(0, SETTINGS.labelChars).trimEnd() + "…";
  }

  // Flat render list: every exchange, plus the sections of the expanded one.
  function buildEntries(exchanges) {
    const entries = [];
    const single = exchanges.length === 1;
    exchanges.forEach((x, xIdx) => {
      // A single-exchange conversation degrades to the old flat section rail
      // (an exchange level with one entry would be noise).
      if (!single) entries.push({ kind: "x", xIdx, sIdx: -1 });
      if (single || xIdx === state.expandedIdx) {
        x.sections.forEach((_, sIdx) => entries.push({ kind: "s", xIdx, sIdx }));
      }
    });
    return entries;
  }

  function entryIndexFor(xIdx, sIdx) {
    if (xIdx < 0) return -1;
    for (let i = 0; i < state.entries.length; i++) {
      const e = state.entries[i];
      if (sIdx >= 0) {
        if (e.kind === "s" && e.xIdx === xIdx && e.sIdx === sIdx) return i;
      } else if (e.kind === "x" && e.xIdx === xIdx) {
        return i;
      }
    }
    // Section requested but list is collapsed / single-exchange fallback:
    // highlight the exchange row instead.
    if (sIdx >= 0) return entryIndexFor(xIdx, -1);
    return -1;
  }

  // The "has sections?" width cue of an exchange's rail tick / popup mini
  // tick, and an exchange row's hover title -- shared between the full
  // rebuild (renderRail) and the in-place refresh (refreshEntriesInPlace)
  // so the two paths can never drift apart.
  function exchangeTickWidth(x) {
    return x.sections.length
      ? SETTINGS.exchangeTickWidthPx
      : SETTINGS.exchangeNoSectionTickWidthPx;
  }
  function popExchangeTickWidth(x) {
    return x.sections.length
      ? SETTINGS.popExchangeTickWidthPx
      : SETTINGS.popExchangeNoSectionTickWidthPx;
  }
  function exchangeRowTitle(x, label) {
    return x.placeholder
      ? "Not loaded yet — click to jump there; the prompt text fills in once loaded"
      : x.label || label;
  }

  // While the popup is open, structural rebuilds are deferred (see the uiHot
  // branch in renderRail) so rows never shift under the cursor -- but that
  // used to freeze CONTENT too: labels arriving while the user hovers (the
  // API prefetch landing, a jumped-to turn mounting, a streaming answer
  // growing headings) stayed "Prompt N ..." until the popup was hidden and
  // reopened. This retouches the EXISTING tick/row pairs in place -- label
  // text, placeholder styling, the has-sections tick widths, titles, aria --
  // strictly 1:1 with what is already on screen: nothing is added, removed,
  // or moved, so the frozen geometry the deferral exists for is preserved.
  // Structural changes (new section rows, added/removed exchanges) still
  // wait for the deferred rebuild that hidePopupAndFlush runs. The index
  // guards cover the misaligned moment when the exchange list shrank under
  // a kept-open popup (edit / branch switch); the flush squares it after.
  function refreshEntriesInPlace() {
    state.entries.forEach((entry, index) => {
      const x = state.exchanges[entry.xIdx];
      const tick = state.ticks[index];
      const row = state.rows[index];
      if (!x || !tick || !row) return;
      if (entry.kind === "x") {
        const label = displayLabel(x);
        const span = row.querySelector(".cor-label");
        if (span && span.textContent !== label) span.textContent = label;
        row.classList.toggle("is-placeholder", !!x.placeholder);
        row.title = exchangeRowTitle(x, label);
        tick.setAttribute(
          "aria-label",
          buildAria("Jump to prompt", x.label, x.order + 1)
        );
        tick.style.setProperty("--w", exchangeTickWidth(x) + "px");
        const mini = row.querySelector(".cor-poptick");
        if (mini) mini.style.setProperty("--w", popExchangeTickWidth(x) + "px");
      } else {
        const section = x.sections[entry.sIdx];
        if (!section) return;
        if (row.textContent !== section.text) row.textContent = section.text;
        row.title = section.text;
        tick.setAttribute(
          "aria-label",
          buildAria("Jump to section", section.text, x.order + 1)
        );
      }
    });
  }

  function renderRail(adapter, force) {
    // A stale timer/observer callback must never render the OLD conversation
    // over the new one -- tick() resets state on route change first.
    if (location.pathname !== state.routeKey) return;
    const rail = ensureRail();
    const exchanges = collectExchanges(adapter);
    const signature = computeSignature(exchanges);

    const sameNodes =
      signature === state.signature &&
      state.exchanges.length === exchanges.length &&
      exchanges.every((x, i) => {
        const prev = state.exchanges[i];
        return prev && prev.els[0] === x.els[0] && x.els[0].isConnected;
      });
    state.exchanges = exchanges; // always refresh the live element handles
    if (sameNodes) {
      updateRailVisibility();
      return;
    }
    // Defer mutation-driven rebuilds while the pointer is in the rail/popup
    // (streaming content would otherwise replace the rows mid-click). Runs
    // from hidePopup. Forced rebuilds (a jump/swap the user just clicked
    // for) go through. Content that arrived for the rows already on screen
    // (prefetched labels, a mounted turn's prompt) still lands LIVE via the
    // in-place refresh -- only the structure waits for the flush.
    if (!force && uiHot() && state.entries.length) {
      state.renderDeferred = true;
      refreshEntriesInPlace();
      updateRailVisibility();
      return;
    }
    state.renderDeferred = false; // this rebuild covers any deferred one
    state.signature = signature;

    // Clamp stale indices (turns can disappear on edit/branch switch).
    if (state.expandedIdx >= exchanges.length) state.expandedIdx = -1;
    if (state.activeX >= exchanges.length) state.activeX = -1;

    const entries = buildEntries(exchanges);
    state.entries = entries;
    // Single-exchange conversations render sections FLAT (no exchange level),
    // so they don't get the extra indent/narrowing step -- same look as the
    // old single-level rail.
    const depthShift = exchanges.length === 1 ? 0 : 1;

    rail.textContent = "";
    state.popupEl.textContent = "";
    state.ticks = [];
    state.rows = [];
    state.hoverIndex = -1;
    const tickFrag = document.createDocumentFragment();
    const rowFrag = document.createDocumentFragment();

    // Which entry is selected RIGHT NOW, resolved before the loop so each fresh
    // tick/row can be born already carrying is-active (see the pre-paint note
    // where the class is applied below).
    const activeIdx = entryIndexFor(state.activeX, state.activeS);

    entries.forEach((entry, index) => {
      const x = exchanges[entry.xIdx];
      const isX = entry.kind === "x";
      const section = isX ? null : x.sections[entry.sIdx];
      const label = isX ? displayLabel(x) : section.text;
      const aria = isX
        ? buildAria("Jump to prompt", x.label, x.order + 1)
        : buildAria("Jump to section", section.text, x.order + 1);

      // Tick mark (no text -- the popup identifies it). Exchanges get the
      // widest, strongest tick -- shorter still when the exchange has no
      // sections to expand (exchangeNoSectionTickWidthPx), same "has sections?"
      // cue as the popup's mini tick; deeper sections get narrower ticks so the
      // hierarchy is visible. --w is the base width; hover/active CSS widens
      // relative to it.
      const tick = document.createElement("button");
      tick.type = "button";
      tick.className = CLS.marker;
      tick.dataset.kind = entry.kind;
      const width = isX
        ? exchangeTickWidth(x)
        : Math.max(
            SETTINGS.tickMinWidthPx,
            SETTINGS.tickBaseWidthPx -
              (section.depth + depthShift) * SETTINGS.tickDepthStepPx
          );
      tick.style.setProperty("--w", width + "px");
      // Deeper section ticks get a shorter slot so their bars pack tighter
      // vertically (space-saving on long answers). depthShift is intentionally
      // NOT applied here -- depth-0 sections keep full spacing; only the deeper
      // levels compress. Exchange ticks keep their CSS height.
      if (!isX) {
        const tickH = Math.max(
          SETTINGS.sectionTickMinHeightPx,
          SETTINGS.sectionTickHeightPx -
            section.depth * SETTINGS.sectionTickHeightStepPx
        );
        tick.style.height = tickH + "px";
      }
      tick.setAttribute("aria-label", aria);
      tick.addEventListener("mouseenter", () => {
        showPopup();
        highlightRow(index, true, true); // + scroll the paired row into the popup
      });
      tick.addEventListener("mouseleave", () => highlightRow(index, false));
      tick.addEventListener("click", (e) => {
        e.preventDefault();
        jumpToEntry(entry);
      });

      // Popup row (the readable label). Exchange rows are bold with a mini
      // exchange tick; section rows indent by hierarchy depth.
      const row = document.createElement("button");
      row.type = "button";
      row.className = CLS.row;
      row.dataset.kind = entry.kind;
      if (isX) {
        row.setAttribute(
          "aria-expanded",
          String(entry.xIdx === state.expandedIdx)
        );
        // A miniature of the rail's exchange tick, in place of the old
        // disclosure triangle. Same height/colours as the rail bar, and it
        // follows the row's is-active/is-hover state via CSS (selected = wider +
        // full --cor-x-color; resting = grey). Shown on EVERY exchange row;
        // section rows get no tick. An exchange with sections gets the full
        // width; one WITHOUT sections gets a shorter bar (nothing to expand) --
        // same "has sections?" cue as the rail's own tick, sized independently
        // via popExchangeTickWidthPx / popExchangeNoSectionTickWidthPx.
        const tk = document.createElement("span");
        tk.className = "cor-poptick";
        tk.style.setProperty("--w", popExchangeTickWidth(x) + "px");
        row.appendChild(tk);
        const span = document.createElement("span");
        span.className = "cor-label";
        span.textContent = label;
        row.appendChild(span);
        if (x.placeholder) row.classList.add("is-placeholder");
      } else {
        row.dataset.depth = String(section.depth);
        row.style.paddingLeft =
          12 + (section.depth + depthShift) * SETTINGS.rowIndentPx + "px";
        row.textContent = label;
      }
      row.title = isX ? exchangeRowTitle(x, label) : label;
      row.addEventListener("mouseenter", () => highlightRow(index, true));
      row.addEventListener("mouseleave", () => highlightRow(index, false));
      row.addEventListener("click", (e) => {
        e.preventDefault();
        jumpToEntry(entry, true, e.clientX); // fromRow + click x for the sticky pin
      });

      // Paint the selected tick/row at its final (selected) size up front.
      // refreshHighlights() below would otherwise add is-active only AFTER the
      // fresh element has painted at base width, and the width transition would
      // then animate it up -- seen as a big->small->big flicker every time a
      // scroll-driven mount rebuilds the rail. A brand-new element that already
      // carries the class paints at the final size with no transition, so the
      // selected tick holds its size across rebuilds. (Condition mirrors
      // refreshHighlights: the active section's ancestor exchange counts too.)
      if (index === activeIdx || (isX && entry.xIdx === state.activeX)) {
        tick.classList.add(CLS.active);
        row.classList.add(CLS.active);
      }

      tickFrag.appendChild(tick);
      rowFrag.appendChild(row);
      state.ticks.push(tick);
      state.rows.push(row);
    });

    rail.appendChild(tickFrag);
    state.popupEl.appendChild(rowFrag);
    updateRailVisibility();
    refreshHighlights();
    status(
      `built ${exchanges.length} exchanges, ${entries.length} rail entries`
    );
  }

  // Swap the accordion to a new exchange and re-render.
  function applyExpansion(xIdx, adapter) {
    clearTimeout(state.accordionTimer);
    state.pendingExpandIdx = -1;
    if (state.expandedIdx === xIdx) return;
    state.expandedIdx = xIdx;
    renderRail(adapter || getActiveAdapter(), true);
  }

  // The scroll-spy wants to swap the accordion: debounce it (hysteresis), and
  // never swap while the pointer is inside the rail/popup (the user may be
  // about to click -- rows must not shift under the cursor).
  function requestExpansion(xIdx) {
    if (xIdx === state.expandedIdx) {
      clearTimeout(state.accordionTimer);
      state.pendingExpandIdx = -1;
      return;
    }
    if (state.pendingExpandIdx === xIdx) return; // already scheduled
    state.pendingExpandIdx = xIdx;
    clearTimeout(state.accordionTimer);
    state.accordionTimer = setTimeout(() => {
      if (state.pendingExpandIdx < 0) return;
      if (uiHot()) return; // applied when the popup hides instead
      applyExpansion(state.pendingExpandIdx);
    }, SETTINGS.accordionDelayMs);
  }

  function applyPendingExpansion() {
    if (state.pendingExpandIdx >= 0 && !uiHot()) {
      applyExpansion(state.pendingExpandIdx);
    }
  }

  // Toggle the linked-hover highlight on ONE tick/row pair (they share an index).
  function setHover(index, on) {
    const row = state.rows[index];
    const tick = state.ticks[index];
    if (row) row.classList.toggle("is-hover", on);
    if (tick) tick.classList.toggle("is-hover", on);
  }

  // Linked hover between a rail TICK and its paired popup ROW: hovering EITHER
  // lights up BOTH, so the pair reads as one thing. `scrollRow` (passed only
  // from a TICK's mouseenter) additionally scrolls the matching row into view
  // inside the popup -- the one scroll the requests named, so a row stranded
  // off-screen in a tall popup surfaces as you sweep the rail. A ROW hover never
  // scrolls: the row is already under the pointer, and the scroll-spy alone owns
  // rail/active-row auto-scroll (refreshHighlights), so a hover-driven scroll
  // would only oscillate against it. Exactly one pair stays lit -- the previous
  // one is cleared before the new one -- so a dropped mouseleave (the fast-flick
  // / synthetic-event gap this code already guards for the popup) can't strand a
  // widened bar on the always-visible rail.
  function highlightRow(index, on, scrollRow) {
    if (on) {
      if (state.hoverIndex >= 0 && state.hoverIndex !== index)
        setHover(state.hoverIndex, false);
      setHover(index, true);
      state.hoverIndex = index;
      if (scrollRow) revealRowInPopup(state.rows[index]);
    } else {
      setHover(index, false);
      if (state.hoverIndex === index) state.hoverIndex = -1;
    }
  }

  function refreshHighlights() {
    const activeIdx = entryIndexFor(state.activeX, state.activeS);
    state.entries.forEach((entry, i) => {
      // The active section's ancestor exchange stays highlighted too, so the
      // two levels never visually disagree.
      const on =
        i === activeIdx ||
        (entry.kind === "x" && entry.xIdx === state.activeX);
      state.ticks[i].classList.toggle(CLS.active, on);
      state.rows[i].classList.toggle(CLS.active, on);
    });
    const activeTick = state.ticks[activeIdx];
    if (activeTick) activeTick.scrollIntoView({ block: "nearest" });
    scrollActiveRowIntoView();
  }

  function updateRailVisibility() {
    const rail = state.railEl;
    if (!rail) return;
    const count = state.entries.length;
    let show =
      state.enabled &&
      count >= SETTINGS.minItems &&
      window.innerWidth >= SETTINGS.minViewportWidth;

    positionRail();

    if (show) {
      const adapter = getActiveAdapter();
      const colRight = adapter ? adapter.getColumnRight(state.exchanges) : 0;
      if (colRight > 0) {
        const need = railRightOffset() + SETTINGS.railWidth + SETTINGS.railGap;
        if (window.innerWidth - colRight < need) show = false;
      }
    }

    rail.style.display = show ? "flex" : "none";
    if (show) centerRailVertically();
    if (!show) hidePopup();
  }

  // Center the rail vertically as if the TALLEST possible expansion were open,
  // so the exchange ticks sit a little higher and leave room below for the
  // section ticks -- and so opening an exchange never shifts the exchange ticks
  // ABOVE it (its sections push the exchanges BELOW it down; the ones above, and
  // the opened one, hold their position). We keep the CSS `top: 50%` and override
  // only the translate, moving the rail up by half of (COLLAPSED height + the
  // biggest exchange's section-tick stack). Both terms are independent of WHICH
  // exchange is open (collapsed = every exchange tick + padding; the reserve =
  // the max section stack over all exchanges), so switching the open exchange
  // never moves the exchange ticks -- only discovering a bigger section list (by
  // scrolling) grows the reserve. When the biggest exchange is open the rail is
  // exactly centered; smaller (or no) expansions sit a bit high with the
  // reserved space unused below. Single-exchange conversations have no exchange
  // level (their sections render flat), so they center on the actual height.
  function centerRailVertically() {
    const rail = state.railEl;
    if (!rail) return;
    let collapsed = 0;
    let hasExchange = false;
    for (const t of state.ticks) {
      if (t.dataset.kind === "x") {
        collapsed += t.offsetHeight;
        hasExchange = true;
      }
    }
    if (!hasExchange) {
      rail.style.transform = "translateY(-50%)";
      return;
    }
    const cs = getComputedStyle(rail);
    collapsed += parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    rail.style.transform = `translateY(-${Math.round(
      (collapsed + maxSectionsHeightPx()) / 2
    )}px)`;
  }

  // Height of the tallest section-tick stack across all (known) exchanges -- the
  // extra height the rail would gain if the exchange with the most sections were
  // open. Computed from the cached section lists (not the DOM, since only the
  // open exchange's section ticks are mounted), mirroring renderRail's per-depth
  // tick height exactly so the reservation matches what actually renders.
  function maxSectionsHeightPx() {
    let max = 0;
    for (const x of state.exchanges) {
      let h = 0;
      for (const s of x.sections) {
        h += Math.max(
          SETTINGS.sectionTickMinHeightPx,
          SETTINGS.sectionTickHeightPx -
            s.depth * SETTINGS.sectionTickHeightStepPx
        );
      }
      if (h > max) max = h;
    }
    return max;
  }

  /* -------------------------------------------------------------------- *
   * 8. Scroll-spy + jumping
   * -------------------------------------------------------------------- */
  // Scroll-spy is plain geometry (no IntersectionObserver): virtualization
  // unmounts nodes without exit events and remounts fresh ones, which strands
  // observer-based state. Position math over the persistent shells is
  // deterministic. Zero-height (unmounted) shells share their neighbour's
  // top, and "last exchange whose top is above the reading line" resolves
  // those ties correctly.
  // The scroll container is cached (re-derived only when it leaves the DOM):
  // finding it walks ancestors with getComputedStyle, far too expensive for
  // every scroll frame.
  function getScroller() {
    if (state.scrollerEl && state.scrollerEl.isConnected)
      return state.scrollerEl;
    const anchor = state.exchanges.find((x) =>
      x.els.some((el) => el.isConnected)
    );
    const el = anchor && anchor.els.find((e) => e.isConnected);
    state.scrollerEl = el ? findScrollContainer(el) : null;
    return state.scrollerEl;
  }

  function readingLineY() {
    const scroller = getScroller();
    const rect = scroller
      ? scroller.getBoundingClientRect()
      : { top: 0, height: window.innerHeight };
    return rect.top + Math.min(280, rect.height * SETTINGS.readingLine);
  }

  function spyNow(adapter) {
    if (!state.enabled || !state.exchanges.length) return;
    // Selection pinned by a click-jump: leave activeX/activeS + the accordion
    // exactly where the click put them until the user actually scrolls the
    // conversation (which lifts the lock -- see onConversationScroll).
    if (state.selLocked) return;
    const line = readingLineY();

    let ax = -1;
    for (let i = 0; i < state.exchanges.length; i++) {
      // Only content that actually renders (mounted, nonzero height) can be
      // under the reading line: unmounted 0-height shells all collapse onto
      // their neighbour's top and would otherwise steal the active state.
      const el = state.exchanges[i].els.find(
        (e) => e.isConnected && e.getBoundingClientRect().height > 0
      );
      if (!el) continue;
      if (el.getBoundingClientRect().top <= line) ax = i;
      else break;
    }
    if (ax === -1) ax = 0;

    let as = -1;
    const x = state.exchanges[ax];
    if (x) {
      const headings = adapter.readHeadings(x);
      for (let j = 0; j < headings.length && j < x.sections.length; j++) {
        if (headings[j].getBoundingClientRect().top <= line + 40) as = j;
        else break;
      }
    }

    const changed = ax !== state.activeX || as !== state.activeS;
    state.activeX = ax;
    state.activeS = as;
    if (changed) refreshHighlights();
    requestExpansion(ax);
  }

  function scheduleSpy() {
    if (state.spyRaf) return;
    state.spyRaf = requestAnimationFrame(() => {
      state.spyRaf = 0;
      const adapter = getActiveAdapter();
      if (adapter) spyNow(adapter);
    });
  }

  // True only for a scroll of the CONVERSATION scroller (the same element the
  // spy reads) -- NOT our own popup/rail auto-scrolling, whose scroll events
  // also bubble to the window-capture listener and must be ignored here.
  function isConversationScroll(e) {
    const scroller = getScroller();
    if (scroller) return e.target === scroller;
    const t = e.target;
    return (
      t === document || t === document.documentElement || t === document.body
    );
  }

  // The user's own conversation scroll -- the signal to stop assuming the last
  // click was "correct" and let the spy drive again. Lifts a click-jump's
  // selection pin (and dismisses a pinned popup). Our OWN jump scroll fires
  // scroll events too, so anything within postJumpGraceMs of our last
  // programmatic scrollTop write is treated as ours and ignored.
  function onConversationScroll(e) {
    if (!isConversationScroll(e)) return;
    if (performance.now() - state.progScrollAt <= SETTINGS.postJumpGraceMs)
      return;
    if (state.selLocked) {
      state.selLocked = false;
      scheduleSpy(); // resync the highlight to where the user actually is now
    }
    if (state.stickyClick) endStickyClick();
  }

  function setScrollTop(scroller, value) {
    // Stamp every programmatic conversation scroll so onConversationScroll can
    // tell the jump's own scroll from a real user scroll (and not lift the pin).
    state.progScrollAt = performance.now();
    if (scroller) scroller.scrollTop = value;
    else window.scrollTo(0, value);
  }
  function getScrollTop(scroller) {
    return scroller
      ? scroller.scrollTop
      : window.scrollY || document.documentElement.scrollTop || 0;
  }

  function smoothScrollTo(scroller, target, done) {
    // Token: starting a new animation (or a route change) cancels any
    // in-flight one, so two animations never fight over scrollTop.
    const anim = ++state.scrollAnim;
    const current = getScrollTop(scroller);
    const distance = target - current;
    if (prefersReducedMotion() || document.hidden || Math.abs(distance) < 8) {
      setScrollTop(scroller, target);
      if (done) done();
      return;
    }
    const duration = Math.min(500, Math.max(180, Math.abs(distance) * 0.5));
    const t0 = performance.now();
    const ease = (t) => 1 - Math.pow(1 - t, 3);
    function step(now) {
      if (anim !== state.scrollAnim) return; // superseded -- stop writing
      const p = Math.min(1, (now - t0) / duration);
      setScrollTop(scroller, current + distance * ease(p));
      if (p < 1) requestAnimationFrame(step);
      else if (done) done();
    }
    requestAnimationFrame(step);
  }

  // Scroll so `getEl()` sits under the sticky header -- then re-measure and
  // repeat: mounting/unmounting neighbours shifts positions while we travel,
  // so a single pass routinely lands wide of the target. `getEl` is re-run
  // every round because the target element itself may be replaced on remount.
  function settleScrollToEl(getEl, seq, done) {
    let rounds = 0;
    function pass() {
      if (seq !== state.jumpSeq) return; // superseded by a newer jump
      const el = getEl();
      if (!el || !el.isConnected) {
        if (done) done(false);
        return;
      }
      const scroller = findScrollContainer(el);
      const offset = measureStickyOffset();
      const current = getScrollTop(scroller);
      const base = scroller ? scroller.getBoundingClientRect().top : 0;
      const target = Math.max(
        0,
        el.getBoundingClientRect().top - base + current - offset
      );
      if (Math.abs(target - current) <= SETTINGS.settleTolerancePx) {
        if (done) done(true);
        return;
      }
      rounds += 1;
      smoothScrollTo(scroller, target, () => {
        if (seq !== state.jumpSeq) return;
        if (rounds >= SETTINGS.settleRounds) {
          if (done) done(true);
          return;
        }
        // Give the virtualizer a beat to mount what is now near the viewport
        // (mounting changes heights, which moves the target).
        setTimeout(pass, 160);
      });
    }
    pass();
  }

  function flashEl(el) {
    if (!el) return;
    clearTimeout(state.flashTimer);
    el.classList.remove(CLS.flash);
    void el.offsetWidth;
    el.classList.add(CLS.flash);
    state.flashTimer = setTimeout(
      () => el.classList.remove(CLS.flash),
      SETTINGS.flashDurationMs + 100
    );
  }

  function jumpToEntry(entry, fromRow, clickX) {
    const adapter = getActiveAdapter();
    if (!adapter) return;
    // Clicking the ALREADY-open exchange's own row (its tick/label) does
    // nothing: it's already expanded, so don't dismiss the popup or re-jump --
    // just leave everything as it is.
    if (fromRow && entry.kind === "x" && entry.xIdx === state.expandedIdx) return;
    // Clicking a DIFFERENT exchange from a popup ROW re-opens the popup on the
    // newly-expanded exchange and PINS it open. jumpToExchange forces the
    // accordion swap + rebuild and scrolls the conversation; showPopup then
    // re-centers the popup box on the new (taller/shorter) content, which
    // usually moves it vertically off the pointer -- so instead of an
    // immediate mouseleave dismissal we pin it (state.stickyClick) and let the
    // pointermove handler dismiss it only when the pointer leaves the popup's
    // horizontal band. See startObserver's sticky pointermove listener.
    const previewNewExchange =
      fromRow && entry.kind === "x" && entry.xIdx !== state.expandedIdx;
    if (previewNewExchange) {
      jumpToExchange(entry.xIdx, adapter);
      showPopup(); // re-centre the popup box on the new (taller/shorter) content
      // Pin only if the popup actually opened (showPopup no-ops when the rail is
      // hidden). Anchor the keep-open band's left edge at the popup's left OR the
      // click x, whichever is further left -- so a narrower new box that no
      // longer reaches the pointer doesn't dismiss on the first jiggle.
      state.stickyClick = !state.popupEl.hidden;
      if (state.stickyClick) {
        state.stickyLeft = Math.min(
          state.popupEl.getBoundingClientRect().left,
          typeof clickX === "number" ? clickX : Infinity
        );
        cancelHidePopup();
      }
      return;
    }
    // Otherwise hide FIRST: the jump forces a rebuild, which must not be
    // deferred by the popup still counting as "open".
    hidePopup();
    if (entry.kind === "x") jumpToExchange(entry.xIdx, adapter);
    else jumpToSection(entry.xIdx, entry.sIdx, adapter);
  }

  function jumpToExchange(xIdx, adapter) {
    const x = state.exchanges[xIdx];
    if (!x) return;
    const key = x.key; // survives index shifts while the jump is in flight
    const seq = ++state.jumpSeq;
    state.selLocked = true; // pin this selection until the user scrolls
    state.activeX = xIdx;
    state.activeS = -1;
    applyExpansion(xIdx, adapter);
    refreshHighlights();

    const liveX = () => state.exchanges.find((e) => e.key === key);
    const anchorEl = () => {
      const live = liveX();
      return live && live.els.find((e) => e.isConnected);
    };
    const isMounted = () => {
      const live = liveX();
      return (
        live &&
        live.els.some(
          (e) => e.isConnected && e.getBoundingClientRect().height > 0
        )
      );
    };
    const flashTarget = () => {
      const live = liveX();
      const el = live && (live.userEl || live.els[0]);
      flashEl(el && el.isConnected ? el : null);
    };

    settleScrollToEl(anchorEl, seq, () => {
      if (seq !== state.jumpSeq) return;
      if (isMounted()) {
        flashTarget();
        return;
      }
      // The exchange's content is unmounted (0-height shell), so we're
      // parked on a collapsed point. ChatGPT mounts it on the user's next
      // real wheel tick -- wait for that, then re-aim at the real position.
      const deadline = performance.now() + SETTINGS.mountWaitMs;
      (function poll() {
        if (seq !== state.jumpSeq) return;
        if (isMounted()) {
          settleScrollToEl(anchorEl, seq, flashTarget);
          return;
        }
        if (performance.now() < deadline)
          setTimeout(poll, SETTINGS.mountPollMs);
        else status("exchange content never mounted (nudge the wheel)");
      })();
    });
  }

  // Jump to a section that may live in UNMOUNTED content: aim at whatever is
  // resolvable now; if the heading isn't mounted, go to the exchange shell
  // first, wait for the content to mount, then re-aim at the heading.
  function jumpToSection(xIdx, sIdx, adapter) {
    const x = state.exchanges[xIdx];
    if (!x) return;
    const key = x.key; // survives index shifts while the jump is in flight
    const seq = ++state.jumpSeq;
    state.selLocked = true; // pin this selection until the user scrolls
    state.activeX = xIdx;
    state.activeS = sIdx;
    applyExpansion(xIdx, adapter);
    refreshHighlights();

    const wantText = (x.sections[sIdx] && x.sections[sIdx].text) || null;
    const liveX = () => state.exchanges.find((e) => e.key === key);
    const resolve = () => {
      const live = liveX();
      if (!live) return null;
      const headings = adapter.readHeadings(live);
      if (!headings.length) return null;
      // Trust the cached index while its heading still carries the cached
      // text: duplicate titles ("Example", "Summary") must resolve to the
      // exact one clicked. The text search only rescues a SHIFTED index
      // (the answer changed since the harvest).
      const byIdx = headings[sIdx];
      if (
        byIdx &&
        (!wantText || normalizeText(byIdx.textContent) === wantText)
      ) {
        return byIdx;
      }
      if (wantText) {
        const byText = headings.find(
          (h) => normalizeText(h.textContent) === wantText
        );
        if (byText) return byText;
      }
      return byIdx || null;
    };

    if (resolve()) {
      settleScrollToEl(resolve, seq, () => flashEl(resolve()));
      return;
    }

    // Two-phase: shell first; ChatGPT mounts the content on the user's next
    // real wheel tick, and the poll then finishes on the exact heading. The
    // selection stays pinned (selLocked) to the clicked section meanwhile -- the
    // very wheel tick that mounts the content is a real user scroll, so it also
    // lifts the pin and the spy takes over from wherever the user lands.
    settleScrollToEl(
      () => {
        const live = liveX();
        return live && live.els.find((e) => e.isConnected);
      },
      seq,
      () => {
        if (seq !== state.jumpSeq) return;
        const deadline = performance.now() + SETTINGS.mountWaitMs;
        (function poll() {
          if (seq !== state.jumpSeq) return;
          if (resolve()) {
            settleScrollToEl(resolve, seq, () => flashEl(resolve()));
            return;
          }
          if (performance.now() < deadline)
            setTimeout(poll, SETTINGS.mountPollMs);
          else status("section never mounted; stayed at the exchange");
        })();
      }
    );
  }

  /* -------------------------------------------------------------------- *
   * 9. Native-rail detection + positioning
   * -------------------------------------------------------------------- */
  // Find ChatGPT's OWN native scroll-timeline rail: a COLUMN of several thin
  // horizontal bar <button>s hugging the right edge. Returns { rail, ticks }
  // or null. The match is deliberately strict -- a real rail is many ticks
  // stacked in a narrow, tall, right-edge container -- because a loose "any
  // button with these classes" match was the bug: a single stray/transient
  // element matching the utility classes (or a hit mid-fade) got measured
  // from its parent, which sits far from the right edge, producing a huge
  // offset that shoved our rail onto the answer text. Several of the user's
  // layouts render no native rail at all, so detection must be impossible to
  // spoof. Excludes our own rail.
  function detectNativeRail() {
    const ticks = Array.from(
      document.querySelectorAll(SETTINGS.nativeTickSelector)
    ).filter(
      (t) =>
        t.parentElement &&
        t !== state.railEl &&
        !(state.railEl && state.railEl.contains(t))
    );
    if (ticks.length < 3) return null; // a genuine rail is a stack of ticks

    // Group the ticks by parent and take the container holding most of them.
    const byParent = new Map();
    for (const t of ticks) {
      const list = byParent.get(t.parentElement) || [];
      list.push(t);
      byParent.set(t.parentElement, list);
    }
    let rail = null;
    let railTicks = [];
    byParent.forEach((list, parent) => {
      if (list.length > railTicks.length) {
        rail = parent;
        railTicks = list;
      }
    });
    if (!rail || railTicks.length < 3) return null;

    // Must be a narrow column (taller than wide) actually hugging the right
    // edge -- not a row of controls or something parked mid-page. Orientation
    // (height > width) is used instead of an absolute height so a short rail
    // (few turns) still qualifies, while a horizontal toolbar never does.
    const r = rail.getBoundingClientRect();
    const nearRight = r.right > window.innerWidth - 80;
    const narrowColumn = r.width > 0 && r.width < 80 && r.height > r.width;
    if (!nearRight || !narrowColumn) return null;
    return { rail, ticks: railTicks };
  }

  // Remember how far in from the right edge OUR rail must sit to clear the
  // native one. Measured from the TICKS' own left edges (stable regardless of
  // the rail's fade animation, unlike the parent container's width) and
  // CLAMPED to nativeClearanceMaxPx, so the offset can never reach the
  // message column. The value sticks (max) within a conversation to avoid
  // jitter, but is reset on every route change (see resetForRouteChange) so a
  // stale reading from one conversation can't poison the next.
  function noteNativeRail(detected) {
    state.nativeSeen = true;
    const lefts = detected.ticks
      .map((t) => t.getBoundingClientRect().left)
      .filter((x) => x > 0);
    if (!lefts.length) return;
    const nativeLeft = Math.min(...lefts);
    const clearance = Math.round(
      window.innerWidth - nativeLeft + SETTINGS.railGap
    );
    const clamped = Math.min(
      SETTINGS.nativeClearanceMaxPx,
      Math.max(SETTINGS.rightInset, clearance)
    );
    state.nativeClearancePx = Math.max(state.nativeClearancePx, clamped);
  }

  // How far in from the right edge our rail should sit: flush by default, or
  // fully clear of ChatGPT's native rail (measured) once that's detected.
  function railRightOffset() {
    if (!state.nativeSeen) return SETTINGS.rightInset;
    return Math.max(SETTINGS.nativeClearance, state.nativeClearancePx);
  }

  // Place the rail at the right edge, or just left of ChatGPT's native rail.
  function positionRail() {
    const rail = state.railEl;
    if (!rail) return;
    rail.style.right = railRightOffset() + "px";
  }

  /* -------------------------------------------------------------------- *
   * 9c. Composer-button tooltip (shared by both toggle icons)
   * -------------------------------------------------------------------- */
  // A ChatGPT-native-style hover tooltip: the same dark pill ChatGPT shows over
  // its own composer icons (e.g. "Dictate"). We can't reuse ChatGPT's tooltip
  // (it's React-driven, keyed to its own buttons), so we mirror it: one shared
  // <div> parked on <body>, position: fixed so no toolbar overflow clips it,
  // shown on hover / keyboard-focus of a toggle. Styling matches ChatGPT's pill
  // 1:1 (bg #1b1b1b, white 12px/600 text, 8px radius, 4/8 padding, subtle
  // border, ~6px gap) -- see the #cor-tooltip rule in STYLE. It replaces each
  // toggle's plain `title` (whose OS tooltip is slow, unstyled, and would double
  // up with this one); the accessible name moves to `aria-label`.
  //
  // Placement mirrors ChatGPT's: below the button, flipping above when there's
  // no room (the composer sits at the viewport bottom in a conversation, so the
  // pill lands above -- exactly what you see over the Dictate button). Timing
  // mirrors it too: a short delay on first hover, then instant while you glide
  // between the two adjacent toggles (a shared "recently shown" window).
  const TOOLTIP_GAP_PX = 6; // native --spacing(4px) + the pill's mt-0.5(2px)
  const TOOLTIP_DELAY_MS = 350; // wait before the first hover shows the pill
  const TOOLTIP_GROUP_MS = 400; // within this of the last hide -> show instantly
  const tipState = { el: null, timer: 0, anchor: null, lastHidden: -Infinity };

  function ensureTooltipEl() {
    if (tipState.el && tipState.el.isConnected) return tipState.el;
    const el = document.createElement("div");
    el.id = IDS.tooltip;
    el.setAttribute("role", "tooltip");
    el.hidden = true;
    (document.body || document.documentElement).appendChild(el);
    tipState.el = el;
    return el;
  }

  // Park the pill against a button: centred horizontally, below by default, but
  // flipped above when it would spill past the viewport bottom. Reads offsetWidth
  // first, which also forces the reflow that lets the opacity fade-in fire.
  function positionTooltip(btn) {
    const el = tipState.el;
    const r = btn.getBoundingClientRect();
    const m = 4; // keep this far from the viewport edges
    const tw = el.offsetWidth;
    const th = el.offsetHeight;
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(m, Math.min(left, window.innerWidth - tw - m));
    let top = r.bottom + TOOLTIP_GAP_PX;
    if (top + th > window.innerHeight - m) top = r.top - TOOLTIP_GAP_PX - th;
    el.style.left = Math.round(left) + "px";
    el.style.top = Math.round(top) + "px";
  }

  function showTooltip(btn, text) {
    const el = ensureTooltipEl();
    el.textContent = text;
    el.hidden = false;
    positionTooltip(btn); // reads offsetWidth -> reflow -> the class below fades
    el.classList.add("is-shown");
  }

  function hideTooltip() {
    clearTimeout(tipState.timer);
    tipState.anchor = null;
    if (tipState.el) {
      tipState.el.hidden = true;
      tipState.el.classList.remove("is-shown");
    }
    tipState.lastHidden = performance.now();
  }

  // Keep a live tooltip's text in sync when a toggle flips state under it (e.g.
  // activated by keyboard while focused, so it stays open across the change).
  function refreshTooltip(btn, text) {
    const el = tipState.el;
    if (tipState.anchor === btn && el && !el.hidden) {
      el.textContent = text;
      positionTooltip(btn);
    }
  }

  // Wire hover + keyboard-focus tooltip behaviour onto one toggle. `getText` is
  // read at show-time so the pill reflects the button's current state.
  function attachTooltip(btn, getText) {
    const open = () => {
      tipState.anchor = btn;
      clearTimeout(tipState.timer);
      const fire = () => {
        if (tipState.anchor === btn) showTooltip(btn, getText());
      };
      // Skip the delay if a sibling tooltip was just up -- the two toggles read
      // as one group, like ChatGPT's own adjacent composer icons.
      if (performance.now() - tipState.lastHidden < TOOLTIP_GROUP_MS) fire();
      else tipState.timer = setTimeout(fire, TOOLTIP_DELAY_MS);
    };
    const close = () => {
      if (tipState.anchor === btn) hideTooltip();
      else clearTimeout(tipState.timer);
    };
    btn.addEventListener("mouseenter", open);
    btn.addEventListener("mouseleave", close);
    // Keyboard focus only (not the focus a mouse click leaves behind, which
    // would strand the pill open after activating the toggle).
    btn.addEventListener("focus", () => {
      if (btn.matches(":focus-visible")) open();
    });
    btn.addEventListener("blur", close);
    // A click both activates the toggle and dismisses the pill, matching native.
    btn.addEventListener("click", hideTooltip);
  }

  /* -------------------------------------------------------------------- *
   * 10. Toggle button (an icon button on the composer bar)
   * -------------------------------------------------------------------- */
  const RAIL_ICON =
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/>' +
    '<line x1="4" y1="6" x2="4.01" y2="6"/><line x1="4" y1="12" x2="4.01" y2="12"/><line x1="4" y1="18" x2="4.01" y2="18"/></svg>';

  // Short, native-style label (also the tooltip text). State-aware, like
  // ChatGPT's own toggles ("Open sidebar" / "Close sidebar").
  function railToggleLabel() {
    return state.enabled ? "Hide conversation rail" : "Show conversation rail";
  }

  function applyToggleAppearance(btn) {
    btn.classList.toggle(CLS.on, state.enabled);
    btn.setAttribute("aria-pressed", String(state.enabled));
    // aria-label (not title) so there's no unstyled OS tooltip alongside our own.
    const label = railToggleLabel();
    btn.setAttribute("aria-label", label);
    refreshTooltip(btn, label);
  }

  function setEnabled(value) {
    state.enabled = value;
    writeEnabled(value);
    const btn = document.getElementById(IDS.toggleBtn);
    if (btn) applyToggleAppearance(btn);
    if (value) {
      const adapter = getActiveAdapter();
      if (adapter) {
        state.signature = ""; // force a rebuild
        renderRail(adapter);
        spyNow(adapter);
      } else {
        updateRailVisibility();
      }
    } else {
      updateRailVisibility();
      hidePopup();
    }
    log(value ? "rail enabled" : "rail disabled");
  }

  function makeToggleButton() {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = IDS.toggleBtn;
    btn.className = "cor-toggle-icon";
    btn.innerHTML = RAIL_ICON;
    applyToggleAppearance(btn);
    attachTooltip(btn, railToggleLabel);
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setEnabled(!state.enabled);
    });
    return btn;
  }

  function ensureToggleButton(adapter) {
    const existing = document.getElementById(IDS.toggleBtn);
    if (existing && existing.isConnected) return;

    const toolbar = adapter.findComposerToolbar();
    if (toolbar) {
      toolbar.insertBefore(makeToggleButton(), toolbar.firstChild);
      status("toggle injected on composer bar");
      return;
    }
    const form = adapter.findComposerForm();
    if (!form || form.querySelector(`#${IDS.toggleWrap}`)) return;
    const wrap = document.createElement("div");
    wrap.id = IDS.toggleWrap;
    const btn = makeToggleButton();
    btn.classList.add("cor-toggle-fallback");
    wrap.appendChild(btn);
    form.prepend(wrap);
    status("toggle injected (fallback row)");
  }

  /* -------------------------------------------------------------------- *
   * 10b. Native-rail hide (collapse ChatGPT's own scroll-timeline rail)
   * -------------------------------------------------------------------- */
  // The hide itself is CSS (a `display:none` rule), but it is deliberately NOT
  // gated behind a class on <html>: ChatGPT is a Next.js/React app that OWNS
  // <html>'s className (it holds the theme, e.g. "light") and re-renders <html>
  // on hydration and on SPA navigation, which WIPES any class we add there --
  // that made the hide silently drop until it was re-toggled. Instead we toggle
  // by INJECTING or REMOVING our own <style id=IDS.hideStyle>: React does not
  // manage our style element, so it survives re-renders + navigation, and the
  // rule hides the native rail the instant it mounts. `display:none` (not
  // visibility:hidden) collapses the native rail to 0x0, so detectNativeRail
  // then measures nothing and OUR rail stops offsetting left -- it snaps flush
  // right, no gap for a rail that is no longer shown.

  // Classic "eye-off" glyph -- reads as "hide".
  const EYE_OFF_ICON =
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/>' +
    '<path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/>' +
    '<path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/>' +
    '<line x1="1" y1="1" x2="23" y2="23"/></svg>';

  // Short, native-style label (also the tooltip text). "native rail" = ChatGPT's
  // own scroll-timeline rail, distinct from our overview rail.
  function hideToggleLabel() {
    return state.hideNative ? "Show native rail" : "Hide native rail";
  }

  function applyHideToggleAppearance(btn) {
    // Uses CLS.on for its lit state, but its own base class (cor-hide-toggle-icon)
    // means the accent-colour rule for the rail toggle never touches it -- it
    // goes grey -> full-strength currentColor (black in light / white in dark).
    btn.classList.toggle(CLS.on, state.hideNative);
    btn.setAttribute("aria-pressed", String(state.hideNative));
    // aria-label (not title) so there's no unstyled OS tooltip alongside our own.
    const label = hideToggleLabel();
    btn.setAttribute("aria-label", label);
    refreshTooltip(btn, label);
  }

  // The ungated hide rule. It lives in its OWN <style> element (added when
  // hiding, removed when showing) rather than behind an <html> class -- see the
  // note above. It targets the native rail's container ("an element whose direct
  // child is a native tick"); the second selector also collapses the wrapper
  // ChatGPT fades AROUND the strip. The bounded "> * >" depth can't climb to
  // <main>/<body>, and OUR ticks are .cor-marker (no Tailwind classes) so they
  // never match.
  const HIDE_NATIVE_CSS =
    ":has(> " +
    SETTINGS.nativeTickSelector +
    "), :has(> * > " +
    SETTINGS.nativeTickSelector +
    ") { display: none !important; }";

  function applyHideNativeState() {
    const existing = document.getElementById(IDS.hideStyle);
    if (state.hideNative) {
      if (!existing) {
        const s = document.createElement("style");
        s.id = IDS.hideStyle;
        s.textContent = HIDE_NATIVE_CSS;
        (document.head || document.documentElement).appendChild(s);
      }
    } else if (existing) {
      existing.remove();
    }
    const btn = document.getElementById(IDS.hideToggleBtn);
    if (btn) applyHideToggleAppearance(btn);
  }

  function setHideNative(value) {
    state.hideNative = value;
    writeHideNative(value);
    applyHideNativeState();
    // Toggling the hide changes whether ChatGPT's native rail occupies space, so
    // OUR rail's right-offset must be recomputed NOW. Adding/removing our hide
    // <style> (in <head>) does not trip the MutationObserver (it watches
    // document.body), so don't wait for the next tick(): drop the cached
    // native-rail offset and re-measure. With hide ON the native rail is
    // display:none -> it measures 0x0 -> detectNativeRail returns null -> our
    // rail snaps flush right; with hide OFF it re-measures -> our rail offsets
    // left of it again.
    state.nativeSeen = false;
    state.nativeClearancePx = 0;
    const nativeRail = detectNativeRail();
    if (nativeRail) noteNativeRail(nativeRail);
    updateRailVisibility();
    log(value ? "native rail hidden" : "native rail shown");
  }

  function makeHideToggleButton() {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = IDS.hideToggleBtn;
    btn.className = "cor-hide-toggle-icon";
    btn.innerHTML = EYE_OFF_ICON;
    applyHideToggleAppearance(btn);
    attachTooltip(btn, hideToggleLabel);
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setHideNative(!state.hideNative);
    });
    return btn;
  }

  // Park the eye-off button immediately to the RIGHT of the rail toggle,
  // wherever that lives (composer toolbar or the fallback wrap). Idempotent;
  // waits for the rail toggle to exist so the two always read as a pair.
  function ensureHideToggleButton() {
    const existing = document.getElementById(IDS.hideToggleBtn);
    if (existing && existing.isConnected) return;
    const railToggle = document.getElementById(IDS.toggleBtn);
    if (!railToggle || !railToggle.isConnected || !railToggle.parentElement)
      return;
    railToggle.insertAdjacentElement("afterend", makeHideToggleButton());
    status("native-rail hide toggle injected");
  }

  /* -------------------------------------------------------------------- *
   * 11. Observers & SPA route handling
   * -------------------------------------------------------------------- */
  function resetForRouteChange() {
    clearTimeout(state.flashTimer);
    clearTimeout(state.popupHideTimer);
    clearTimeout(state.accordionTimer);
    state.jumpSeq += 1; // cancel any in-flight jump
    state.scrollAnim += 1; // cancel any in-flight scroll animation
    state.renderDeferred = false;
    state.scrollerEl = null;
    state.exchanges = [];
    state.xcache = new Map();
    state.entries = [];
    state.ticks = [];
    state.rows = [];
    state.hoverIndex = -1;
    state.stickyClick = false;
    state.signature = "";
    state.expandedIdx = -1;
    state.activeX = -1;
    state.activeS = -1;
    state.pendingExpandIdx = -1;
    state.selLocked = false;
    state.progScrollAt = -Infinity;
    // Prefetched knowledge is per-conversation: the new route re-adopts its
    // own (cached or freshly fetched) blob via maybePrefetchConversation.
    apiState.knowledge = null;
    // Re-derive the native-rail offset per conversation: a measurement from
    // one route must never stick around and mis-place the rail on the next.
    state.nativeSeen = false;
    state.nativeClearancePx = 0;
    if (state.railEl) {
      state.railEl.style.right = SETTINGS.rightInset + "px";
      state.railEl.style.transform = "translateY(-50%)"; // recomputed on next render
      state.railEl.textContent = "";
    }
    if (state.popupEl) {
      state.popupEl.textContent = "";
      state.popupEl.hidden = true;
    }
    document.getElementById(IDS.toggleWrap)?.remove();
    document.getElementById(IDS.toggleBtn)?.remove();
    hideTooltip(); // its anchor button may be about to be torn down
  }

  function tick() {
    const adapter = getActiveAdapter();
    if (!adapter)
      return status("no matching site adapter for " + location.hostname);

    if (location.pathname !== state.routeKey) {
      state.routeKey = location.pathname;
      resetForRouteChange();
    }

    ensureToggleButton(adapter);
    ensureHideToggleButton();
    applyHideNativeState(); // re-assert the hide <style> (idempotent; self-heals if removed)
    const nativeRail = detectNativeRail();
    if (nativeRail) {
      const was = state.nativeSeen;
      noteNativeRail(nativeRail);
      if (!was) log("native rail detected -> offsetting left");
    }

    if (!state.enabled) {
      const rail = document.getElementById(IDS.rail);
      if (rail) rail.style.display = "none";
      return;
    }
    renderRail(adapter);
    spyNow(adapter);
    maybePrefetchConversation();
  }

  function patchHistory(onChange) {
    const wrap = (orig) =>
      function () {
        const result = orig.apply(this, arguments);
        try {
          onChange();
        } catch (_) {
          /* ignore */
        }
        return result;
      };
    history.pushState = wrap(history.pushState);
    history.replaceState = wrap(history.replaceState);
    window.addEventListener("popstate", onChange);
  }

  function startObserver() {
    ensureRail();
    applyHideNativeState(); // inject the hide <style> before the native rail can paint
    const debouncedTick = debounce(tick, SETTINGS.rebuildDebounceMs);

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const t = m.target;
        if (
          t &&
          t.nodeType === 1 &&
          t.closest &&
          t.closest(`#${IDS.rail}, #${IDS.popup}`)
        ) {
          continue;
        }
        debouncedTick();
        return;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    // Scroll-spy: capture-phase listener on window sees scrolls of ANY inner
    // container, so it keeps working whichever element ChatGPT makes the
    // scroller (and after that element is replaced on a route change).
    window.addEventListener("scroll", scheduleSpy, {
      capture: true,
      passive: true,
    });

    // Catch ChatGPT's hover-revealed native rail (it's added/shown only when
    // the pointer nears the right edge) so we can offset ours left of it.
    // Keep re-measuring even after it's first seen: the initial detection can
    // catch the native mid-fade with a partial width, and a later, fuller
    // measurement refines the clearance (which only ever grows).
    let lastNativeCheck = 0;
    window.addEventListener(
      "pointermove",
      (e) => {
        if (e.clientX < window.innerWidth - 90) return;
        const now = e.timeStamp || 0;
        if (now - lastNativeCheck < 250) return;
        lastNativeCheck = now;
        const nativeRail = detectNativeRail();
        if (!nativeRail) return;
        const wasSeen = state.nativeSeen;
        const prevClearance = state.nativeClearancePx;
        noteNativeRail(nativeRail);
        if (!wasSeen || state.nativeClearancePx !== prevClearance) {
          positionRail();
          updateRailVisibility();
          if (!wasSeen) log("native rail detected (hover) -> offsetting left");
        }
      },
      { passive: true }
    );

    // A popup pinned open by a new-exchange row click (state.stickyClick) stays
    // up while the pointer is anywhere within its HORIZONTAL band -- from the
    // popup's left edge rightward (covering the popup and the rail beyond it) --
    // regardless of vertical position, because the popup re-centered on the new
    // exchange and is likely no longer under the pointer. It dismisses only once
    // the pointer moves LEFT out of that band (into the conversation). No move
    // after the click means it simply stays open, by design.
    window.addEventListener(
      "pointermove",
      (e) => {
        if (!state.stickyClick) return;
        if (!state.popupEl || state.popupEl.hidden) {
          state.stickyClick = false;
          return;
        }
        if (e.clientX >= state.stickyLeft) cancelHidePopup(); // in band -> keep pinned
        else endStickyClick(); // moved left out of the band -> dismiss
      },
      { passive: true }
    );

    // The user's own conversation scroll lifts a click-jump's selection pin
    // (so the spy resumes from where they actually are) and dismisses a pinned
    // popup -- a "done with the list, navigating now" signal, and the exact
    // gesture that follows a jump. onConversationScroll ignores our jump's OWN
    // scroll (via postJumpGraceMs), so neither fires until the user really
    // scrolls. Capture-phase so it sees whichever inner element ChatGPT scrolls.
    window.addEventListener("scroll", onConversationScroll, {
      capture: true,
      passive: true,
    });

    window.addEventListener(
      "resize",
      debounce(() => {
        updateRailVisibility();
        hidePopup();
      }, 150)
    );

    patchHistory(debouncedTick);

    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("Toggle conversation overview", () =>
        setEnabled(!state.enabled)
      );
      GM_registerMenuCommand("Toggle ChatGPT native rail hide", () =>
        setHideNative(!state.hideNative)
      );
    }

    tick();
  }

  /* -------------------------------------------------------------------- *
   * 12. Styling (mimics ChatGPT's native scroll-timeline)
   * -------------------------------------------------------------------- */
  // Resolve the exchange-level color per theme: "auto" means near-black on
  // light mode / white on dark; any other value is used as-is in both.
  const X_COLOR_LIGHT =
    SETTINGS.exchangeColor === "auto" ? "#0d0d0d" : SETTINGS.exchangeColor;
  const X_COLOR_DARK =
    SETTINGS.exchangeColor === "auto" ? "#ffffff" : SETTINGS.exchangeColor;
  // Non-selected exchange ticks read as grey (a low mix of the exchange colour
  // over the page); hover sits between that and the full-strength active tick.
  const X_INACTIVE_PCT = SETTINGS.exchangeInactivePct;
  const X_HOVER_PCT = Math.min(100, SETTINGS.exchangeHoverPct);

  // Resolve the SECTION-level accent (SETTINGS.sectionColor). Everything below
  // references a single --cor-accent variable (defined in STYLE, on :root so it
  // reaches the rail, popup, composer toggle, and flashed turns alike) so the
  // theme-reactive bits stay pure CSS. "auto" points it at ChatGPT's own
  // --theme-entity-accent (green fallback) and remaps just the "Default" theme
  // to ChatGPT's neutral gray -- because ChatGPT leaves --theme-entity-accent
  // BLUE for Default while the picker shows a gray swatch (see STYLE). A pinned
  // colour is used verbatim, with no theme remapping.
  // ACCENT is the full-opacity colour; accentMix() derives the translucent
  // shades (matching the old rgba(16,163,127,·) alphas) via color-mix, the
  // same primitive the exchange level already relies on.
  const ACCENT_IS_AUTO = SETTINGS.sectionColor === "auto";
  const ACCENT = "var(--cor-accent)";
  const accentMix = (pct) => `color-mix(in srgb, ${ACCENT} ${pct}%, transparent)`;
  // The same accent at an explicit alpha, hue preserved even at 0. The jump
  // flash animates the accent out to fully transparent; mixing toward the
  // `transparent` keyword (or color-mix at 0%) would fade the keyframe through
  // black instead, so the fade endpoints use this relative-colour form.
  const accentAlpha = (a) => `rgb(from ${ACCENT} r g b / ${a})`;

  const STYLE = `
    /* Section accent (--cor-accent), defined on :root so it inherits to the
       rail, popup, the composer toggle, and the flashed conversation turn
       alike. In "auto" mode it follows ChatGPT's own --theme-entity-accent
       (green fallback); ChatGPT leaves that token BLUE for the "Default" accent
       (gray is only the picker swatch), so auto mode remaps the default theme
       -- and the attribute-absent case -- to ChatGPT's neutral gray
       (--accent-default) to match what the picker shows. A pinned
       SETTINGS.sectionColor is used verbatim, with no remapping. */
    :root { --cor-accent: ${ACCENT_IS_AUTO ? "var(--theme-entity-accent, #10a37f)" : SETTINGS.sectionColor}; }
    ${ACCENT_IS_AUTO ? `html[data-chat-theme="default"], html:not([data-chat-theme]) { --cor-accent: var(--accent-default, #8f8f8f); }` : ""}

    /* The exchange level's accent color (--cor-x-color) follows ChatGPT's
       theme class (html.dark / html.light) with a prefers-color-scheme
       fallback, same as the popup's own dark styling below. */
    #${IDS.rail}, #${IDS.popup} { --cor-x-color: ${X_COLOR_LIGHT}; }
    html.dark #${IDS.rail}, html.dark #${IDS.popup} { --cor-x-color: ${X_COLOR_DARK}; }
    @media (prefers-color-scheme: dark) {
      html:not(.light) #${IDS.rail}, html:not(.light) #${IDS.popup} { --cor-x-color: ${X_COLOR_DARK}; }
    }

    #${IDS.rail} {
      position: fixed;
      right: ${SETTINGS.rightInset}px;
      top: 50%;
      transform: translateY(-50%);
      z-index: 40;
      display: none;
      flex-direction: column;
      align-items: stretch;
      /* No gap: the tick BUTTONS tile the column edge-to-edge so there is no
         dead zone between click targets -- visual spacing comes from each
         button being taller than the bar it draws. */
      gap: 0;
      width: ${SETTINGS.railWidth}px;
      max-height: 50vh;
      overflow-y: auto;
      padding: 6px 4px;
      scrollbar-width: none;
      box-sizing: border-box;
    }
    #${IDS.rail}::-webkit-scrollbar { width: 0; height: 0; }

    /* Tick marks: thin rounded bars like ChatGPT's native rail, tinted with
       the section ACCENT (which follows ChatGPT's own accent colour) so
       they're clearly distinct from ChatGPT's own gray rail. Each tick is a
       full-width, ~10px-tall transparent BUTTON
       (continuous hit areas -- sweeping the pointer vertically always has a
       target); the visible bar is its ::after, right-aligned so narrower
       (deeper) bars indent from the left. Exchange bars are the widest and
       strongest; section bars narrow with depth, and deeper section buttons are
       shorter (height set inline) so their bars pack tighter vertically. --w is
       the per-entry base bar width (set inline); hover/active widen from it. */
    #${IDS.rail} .${CLS.marker} {
      position: relative;
      height: 10px;
      width: 100%;
      flex: 0 0 auto;
      padding: 0;
      border: none;
      background: transparent;
      cursor: pointer;
    }
    #${IDS.rail} .${CLS.marker}::after {
      content: "";
      position: absolute;
      right: 0;
      top: 50%;
      transform: translateY(-50%);
      height: 2px;
      width: var(--w, 18px);
      border-radius: 9999px;
      background: ${accentMix(45)};
      transition: width 0.15s ease, background 0.15s ease;
    }
    #${IDS.rail} .${CLS.marker}:hover::after,
    #${IDS.rail} .${CLS.marker}.is-hover::after { background: ${accentMix(90)}; width: calc(var(--w, 18px) + 4px); }
    /* Selected ticks only change COLOUR by default -- they keep the base width
       so they stay the same size as their neighbours (only hover widens them;
       the generic hover rule above still applies, active or not). The EXCHANGE
       level overrides this below to also widen its selected tick. */
    #${IDS.rail} .${CLS.marker}.${CLS.active}::after { background: ${ACCENT}; }
    #${IDS.rail} .${CLS.marker}:focus-visible { outline: 2px solid ${ACCENT}; outline-offset: -2px; }

    /* Exchange (top-level) bars use --cor-x-color instead of the section
       accent -- black on light / white on dark by default (SETTINGS.exchangeColor).
       These come AFTER the generic hover/active rules so the color wins
       while the width behavior is inherited from them. */
    #${IDS.rail} .${CLS.marker}[data-kind="x"] { height: 11px; }
    #${IDS.rail} .${CLS.marker}[data-kind="x"]::after {
      height: 3px;
      background: color-mix(in srgb, var(--cor-x-color) ${X_INACTIVE_PCT}%, transparent);
    }
    #${IDS.rail} .${CLS.marker}[data-kind="x"]:hover::after,
    #${IDS.rail} .${CLS.marker}[data-kind="x"].is-hover::after {
      background: color-mix(in srgb, var(--cor-x-color) ${X_HOVER_PCT}%, transparent);
    }
    #${IDS.rail} .${CLS.marker}[data-kind="x"].${CLS.active}::after {
      width: calc(var(--w, 18px) + 6px);
      background: var(--cor-x-color);
    }

    /* Hover popup: a rounded card listing exchanges (bold, each with a mini
       exchange tick) and the expanded exchange's sections (indented). */
    #${IDS.popup} {
      position: fixed;
      z-index: 45;
      min-width: 220px;
      max-width: 380px;
      max-height: 70vh;
      overflow-y: auto;
      padding: 6px;
      border-radius: 16px;
      background: #ffffff;
      color: #0d0d0d;
      border: 1px solid rgba(0,0,0,0.08);
      box-shadow: 0 12px 34px rgba(0,0,0,0.18);
      display: flex;
      flex-direction: column;
      /* Rows touch: no dead zone between click targets in the popup either. */
      gap: 0;
      /* Deliberately NO scrollbar-width here: setting it (even to thin) makes
         Chromium 121+ ignore the ::-webkit-scrollbar rules below, which are what
         inset the bar from the rounded corners. Firefox then falls back to its
         default scrollbar (it can't inset via scrollbar-width anyway). */
    }
    #${IDS.popup}[hidden] { display: none; }
    /* Slim scrollbar inset from the popup's rounded corners: the track margin
       keeps the bar clear of the 16px radius at top and bottom, and the thumb's
       transparent border pads it into a floating pill that reads on light and
       dark alike. Chromium only (Firefox uses its default bar -- see note above). */
    #${IDS.popup}::-webkit-scrollbar { width: 11px; }
    #${IDS.popup}::-webkit-scrollbar-track { margin: 14px 0; background: transparent; }
    #${IDS.popup}::-webkit-scrollbar-thumb {
      background-color: rgba(128,128,128,0.45);
      border-radius: 999px;
      border: 3px solid transparent;
      background-clip: padding-box;
    }
    #${IDS.popup}::-webkit-scrollbar-thumb:hover { background-color: rgba(128,128,128,0.7); }
    html.dark #${IDS.popup} {
      background: #2f2f2f; color: #ececec;
      border: 1px solid rgba(255,255,255,0.10);
      box-shadow: 0 12px 34px rgba(0,0,0,0.45);
    }
    @media (prefers-color-scheme: dark) {
      html:not(.light) #${IDS.popup} {
        background: #2f2f2f; color: #ececec;
        border: 1px solid rgba(255,255,255,0.10);
        box-shadow: 0 12px 34px rgba(0,0,0,0.45);
      }
    }

    #${IDS.popup} .${CLS.row} {
      display: block;
      width: 100%;
      /* Don't let the flex column compress rows when the list overflows. */
      flex: 0 0 auto;
      text-align: left;
      background: transparent;
      border: none;
      cursor: pointer;
      padding: 7px 12px;
      border-radius: 10px;
      font: 400 14px/1.35 ui-sans-serif, system-ui, -apple-system, sans-serif;
      color: inherit;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: background 0.1s ease;
    }
    /* Exchange rows read stronger than their section rows. */
    #${IDS.popup} .${CLS.row}[data-kind="x"] {
      font-weight: 600;
      display: flex; align-items: center; gap: 6px;
    }
    #${IDS.popup} .${CLS.row}[data-kind="x"] .cor-label {
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    #${IDS.popup} .${CLS.row}[data-kind="x"].is-placeholder .cor-label {
      opacity: 0.55; font-weight: 400; font-style: italic;
    }
    /* Exchange-row tick: a miniature of the rail's exchange bar, standing in for
       the old disclosure triangle. Its base width is set inline per row via --w
       (popExchangeTickWidthPx with sections / popExchangeNoSectionTickWidthPx
       without). It lives in a fixed-width slot -- sized to the WIDER knob plus
       the +6px the active bar grows -- with the bar ::after RIGHT-aligned (like
       the rail), so changing either knob or hovering/selecting extends the bar
       leftward and the label never shifts. Colours follow the rail's exchange
       tick: resting grey (--cor-x-color at the inactive %), row hover darker + a
       touch wider, selected row full colour + widest. Driven by the row's
       is-active/is-hover classes. Section rows have no tick. */
    #${IDS.popup} .cor-poptick {
      flex: 0 0 auto; align-self: center;
      position: relative;
      width: ${Math.max(SETTINGS.popExchangeTickWidthPx, SETTINGS.popExchangeNoSectionTickWidthPx) + 6}px;
      height: 11px;
    }
    #${IDS.popup} .cor-poptick::after {
      content: "";
      position: absolute;
      right: 0; top: 50%;
      transform: translateY(-50%);
      height: 3px;
      width: var(--w, ${SETTINGS.popExchangeTickWidthPx}px);
      border-radius: 9999px;
      background: color-mix(in srgb, var(--cor-x-color) ${X_INACTIVE_PCT}%, transparent);
      transition: width 0.15s ease, background 0.15s ease;
    }
    #${IDS.popup} .${CLS.row}[data-kind="x"]:hover .cor-poptick::after,
    #${IDS.popup} .${CLS.row}[data-kind="x"].is-hover .cor-poptick::after {
      width: calc(var(--w, ${SETTINGS.popExchangeTickWidthPx}px) + 4px);
      background: color-mix(in srgb, var(--cor-x-color) ${X_HOVER_PCT}%, transparent);
    }
    /* Selected exchange row: bigger + full colour, and it wins over hover (rule
       ordered after hover, same specificity) so the active tick stays put. */
    #${IDS.popup} .${CLS.row}[data-kind="x"].${CLS.active} .cor-poptick::after {
      width: calc(var(--w, ${SETTINGS.popExchangeTickWidthPx}px) + 6px);
      background: var(--cor-x-color);
    }

    #${IDS.popup} .${CLS.row}:hover,
    #${IDS.popup} .${CLS.row}.is-hover { background: rgba(0,0,0,0.06); }
    html.dark #${IDS.popup} .${CLS.row}:hover,
    html.dark #${IDS.popup} .${CLS.row}.is-hover { background: rgba(255,255,255,0.09); }
    /* The in-view section is tinted with the section accent to match its rail
       bars; the in-view EXCHANGE row uses the exchange accent (--cor-x-color). */
    #${IDS.popup} .${CLS.row}.${CLS.active} { background: ${accentMix(16)}; }
    #${IDS.popup} .${CLS.row}.${CLS.active}.is-hover,
    #${IDS.popup} .${CLS.row}.${CLS.active}:hover { background: ${accentMix(24)}; }
    #${IDS.popup} .${CLS.row}[data-kind="x"].${CLS.active} {
      background: color-mix(in srgb, var(--cor-x-color) 13%, transparent);
    }
    #${IDS.popup} .${CLS.row}[data-kind="x"].${CLS.active}.is-hover,
    #${IDS.popup} .${CLS.row}[data-kind="x"].${CLS.active}:hover {
      background: color-mix(in srgb, var(--cor-x-color) 20%, transparent);
    }

    /* Confirmation pulse on the target you jumped to. */
    .${CLS.flash} {
      animation: cor-flash ${SETTINGS.flashDurationMs}ms ease-out;
      border-radius: 6px;
    }
    @keyframes cor-flash {
      0%   { box-shadow: inset 0 0 0 3px ${accentAlpha(0.85)}; }
      100% { box-shadow: inset 0 0 0 3px ${accentAlpha(0)}; }
    }

    /* Toggle: an icon button on the composer bar. */
    .cor-toggle-icon {
      display: inline-flex; align-items: center; justify-content: center;
      width: 36px; height: 36px; border-radius: 9999px;
      border: none; background: transparent; color: currentColor;
      cursor: pointer; padding: 0; margin: 0; opacity: 0.6; flex: 0 0 auto;
    }
    .cor-toggle-icon:hover { background: rgba(127,127,127,0.18); opacity: 0.9; }
    .cor-toggle-icon.${CLS.on} { color: ${ACCENT}; opacity: 1; }
    .cor-toggle-icon svg { width: 20px; height: 20px; display: block; }

    /* (The native-rail HIDE rule itself is not here -- it lives in its own
       toggleable <style id="cor-hide-native-style"> injected by
       applyHideNativeState, because ChatGPT/React owns <html>'s class and would
       wipe a class-gated rule. See HIDE_NATIVE_CSS + section 10b.) */

    /* Native-rail hide toggle: an eye-off icon parked right of the rail toggle.
       Deliberately NOT .cor-toggle-icon, so the accent-colour rule above never
       touches it -- state is colour only: off = dimmed grey; on (native rail
       hidden) = full-strength currentColor (black in light, white in dark). The
       faint pill shows only on hover, matching the rail toggle. */
    .cor-hide-toggle-icon {
      display: inline-flex; align-items: center; justify-content: center;
      width: 36px; height: 36px; border-radius: 9999px;
      border: none; background: transparent; color: currentColor;
      cursor: pointer; padding: 0; margin: 0; opacity: 0.6; flex: 0 0 auto;
    }
    .cor-hide-toggle-icon:hover { background: rgba(127,127,127,0.18); opacity: 0.9; }
    .cor-hide-toggle-icon.${CLS.on} { opacity: 1; }
    .cor-hide-toggle-icon svg { width: 20px; height: 20px; display: block; }

    /* Hover tooltip for the two toggles -- a 1:1 copy of ChatGPT's own composer
       pill (e.g. the "Dictate" one). Always dark in both themes (ChatGPT's pill
       carries a fixed .dark scope), positioned from JS (attachTooltip). */
    #${IDS.tooltip} {
      position: fixed; left: 0; top: 0; z-index: 2000;
      pointer-events: none; max-width: 20rem;
      margin: 0; padding: 4px 8px; border-radius: 8px;
      background: #1b1b1b; border: 1px solid rgba(255,255,255,0.05);
      color: #fff; font-size: 12px; line-height: 16px; font-weight: 600;
      text-align: center; white-space: pre-wrap; overflow: hidden;
      opacity: 0; transition: opacity 120ms ease;
    }
    #${IDS.tooltip}.is-shown { opacity: 1; }

    #${IDS.toggleWrap} {
      display: flex; justify-content: flex-end; width: 100%; margin: 0 0 6px 0;
    }
    #${IDS.toggleWrap} .cor-toggle-fallback {
      width: auto; height: auto; border-radius: 999px;
      border: 1px solid rgba(127,127,127,0.4);
      background: rgba(127,127,127,0.08); padding: 4px 8px; opacity: 0.95;
    }

    @media (max-width: ${SETTINGS.minViewportWidth - 1}px) {
      #${IDS.rail} { display: none !important; }
    }
  `;

  if (typeof GM_addStyle === "function") {
    GM_addStyle(STYLE);
  } else {
    const styleEl = document.createElement("style");
    styleEl.id = "cor-style";
    styleEl.textContent = STYLE;
    document.head.appendChild(styleEl);
  }

  /* -------------------------------------------------------------------- *
   * 13. Script bootstrap
   * -------------------------------------------------------------------- */
  log(
    "v" +
      (typeof GM_info !== "undefined" && GM_info.script
        ? GM_info.script.version
        : "?") +
      " loaded"
  );
  startObserver();
})();
