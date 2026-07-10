# Conversation Overview

A [Tampermonkey](https://www.tampermonkey.net/) userscript for ChatGPT that adds a
right-edge **navigation rail** — native ChatGPT-style tick marks plus a hover popup —
for the conversation and the **numbered headings** (1, 2, 3, …) inside ChatGPT's
answers. Click a tick or a row to jump. Toggle it from a composer-bar icon; it sits
left of ChatGPT's own rail when that's present.

It's a pure navigation aid: it only **reads** — the visible conversation DOM, plus the
same conversation JSON ChatGPT itself loads (so even turns that were never on screen
get their labels) — and scrolls the page. It never touches any hidden system prompt and
never sends, edits, or injects a message on your behalf.

Install: one click on the **[landing page](https://boabab.github.io/conversation-overview/)**
(with Tampermonkey installed), or add [`conversation-overview.user.js`](conversation-overview.user.js) directly.

---

A userscript that mimics ChatGPT's native "scroll timeline" — a column of thin
horizontal **tick marks** pinned to the right edge, with a **hover popup** that lists
the items — organizing the conversation into a **two-level hierarchy**:

- **Exchange** (top level): one of your prompts plus the assistant's response to it.
  Every exchange is always listed — a wide, strong tick and a bold popup row labeled
  with the **prompt text**.
- **Section** (sub level): a markdown heading inside the response (`## …`). The rail
  is an **accordion**: only the exchange you're currently reading shows its section
  ticks and rows; all other exchanges stay collapsed. As you scroll into another
  exchange, the expanded branch follows (with a short delay so fast scrolling doesn't
  make the rail flicker — and never while your pointer is inside the popup, so rows
  don't shift under the cursor).

Interactions:

- **Hover** the rail to open the popup: all exchanges, with the active exchange
  expanded into its indented table of sections; the item in view is highlighted.
- **Click** a tick or a popup row to jump there (with a brief highlight on the landed
  target). Clicking a collapsed exchange expands it, so its sections are one hover away.
- The tick / row for what's currently in view stays **highlighted** as you scroll, and
  the active section's parent exchange is always highlighted with it.
- Deeper sections get a **narrower tick** and a more **indented row**, so the hierarchy
  is visible at a glance. Choose which heading levels count with `sectionLevels`.

**Virtualized rendering, handled.** ChatGPT only keeps the conversation turns near the
viewport mounted — content far off-screen is removed from the DOM (its turn shell
collapses to 0px) and re-added when you scroll near it. The rail builds the exchange
list from the persistent turn shells (so it is always complete), harvests prompt labels
and section lists whenever a turn is mounted, and **caches** them for the rest of the
session — the hierarchy no longer shrinks or loses levels as you scroll. Turns that
have *never* been on screen are **pre-fetched**: the virtualization is DOM-only —
ChatGPT loads the whole conversation as JSON — so the script does one read-only GET of
that same data per conversation and fills in every prompt label and section list up
front. Only if that fetch fails (logged out, endpoint changed) does an exchange fall
back to the italic *"Prompt N …"* placeholder that fills in the first time it mounts;
the DOM text always overrides the prefetched copy once a turn is actually seen. Jumping
into unmounted content is two-phase: the rail scrolls to the exchange, and completes
the jump to the exact section as soon as ChatGPT mounts the content (ChatGPT mounts
only on real user input, so give the wheel a nudge if nothing happens).

If ChatGPT's **own** native rail is showing, this one automatically sits just to its
**left** so the two don't overlap.

A small **list icon** sits inline on the composer bar (next to the other buttons) to
turn the rail on/off; the choice is remembered across reloads. (There's also a *Toggle
conversation overview* entry in the Tampermonkey menu.)

It works on both ChatGPT layouts: the standard desktop layout (the window scrolls) and
the mobile-fallback layout (an inner div scrolls) — the script detects the real scroll
container either way.

## Install

1. Install the Tampermonkey browser extension.
2. Open the Tampermonkey dashboard → **Create a new script**.
3. Replace the contents with [`conversation-overview.user.js`](conversation-overview.user.js) and save.

   *(or open the raw `.user.js` file in the browser and Tampermonkey will offer to install it.)*
4. Open a ChatGPT conversation with a couple of prompts — the rail appears on the
   right edge, and the list-icon toggle appears on the composer bar.

> Already installed an older copy? Re-paste the file into your existing Tampermonkey
> script and save — editing the file on disk does not update the installed copy.

## Configuration

Edit the `SETTINGS` object near the top of the file:

| Field             | Default | Description                                                            |
| ----------------- | ------- | --------------------------------------------------------------------- |
| `sectionLevels`   | `[1, 2, 3]` | Which markdown heading levels (h1=1 … h6=6) inside the answers count as sections. Trim it to hide the smaller sub-headings — e.g. `[1, 2]` or `[1]` for just the top-level sections |
| `exchangeColor`   | `"auto"` | Accent of the exchange level (its ticks + the active exchange row). `"auto"` follows the theme — near-black on light mode, white on dark; any CSS color works instead (e.g. `"#10a37f"` to match the section accent) |
| `sectionColor`    | `"auto"` | Accent of the section level (its ticks, the active-section highlight, focus outlines, the jump flash, and the composer toggle's "on" tint). `"auto"` follows **ChatGPT's own accent color** (Settings → General → Accent color) live — it reads ChatGPT's `--theme-entity-accent` token and falls back to the classic green `#10a37f` if that token ever disappears. The **Default** accent is special-cased to ChatGPT's neutral gray `#8f8f8f`: ChatGPT keeps its accent token *blue* for Default (gray is only the picker swatch), so `"auto"` maps Default to that gray to match what the picker shows. Any CSS color pins it instead (e.g. `"#10a37f"` to force the old green) |
| `accordionDelayMs`| `220`   | How long a newly-active exchange must stay active before the expanded branch swaps to it |
| `mountWaitMs`     | `6000`  | How long a jump into unmounted content waits for ChatGPT to mount it   |
| `minItems`        | `2`     | Smallest number of ticks before the rail appears                      |
| `defaultEnabled`  | `true`  | Whether the rail starts on (until you toggle it)                      |
| `minViewportWidth`| `900`   | Below this width the rail is hidden (collision-prone on narrow screens)|
| `rightInset` / `nativeClearance` | `12` / `56` | Distance from the right edge; once ChatGPT's own rail is detected the rail moves left by a value **measured** from that rail (so they never overlap), with `nativeClearance` as the fallback |
| `railWidth` / `railGap` | `40` / `10` | Width of the tick column (all of it is clickable) and its gap, used to decide whether the right gutter clears the message column before showing the rail |

## How it works

- **Exchanges** are built from ChatGPT's persistent turn shells
  (`section[data-testid="conversation-turn-N"]` with `data-turn="user|assistant"`):
  a user turn starts an exchange, the following assistant turn(s) belong to it. The
  shells exist even for turns whose content is unmounted, so the exchange list is
  always complete. On layouts without shells it falls back to grouping
  `[data-message-author-role]` message nodes directly.
- **Harvest & cache:** prompt labels (from the message bubble, or the writing-block
  preview for long prompts — never the attachment file tiles) and section lists are
  read whenever a turn is mounted and cached by turn key. Cache entries are never
  dropped on unmount — only on route change or when the turn list itself changes
  (edit / branch switch), so a regenerated answer is re-read on sight.
- **Look** mimics ChatGPT's native rail: each item is a thin rounded tick;
  exchange ticks are wider and stronger, section ticks narrow with depth, the active
  one is widest. The click targets are **continuous**: each visible bar is drawn
  inside a full-width, ~10px-tall transparent button, and the buttons tile the
  column edge-to-edge — sweeping the pointer vertically always has a tick (and the
  popup rows touch too, no dead zones). Hovering the rail opens a popup card: bold
  exchange rows (with a disclosure chevron) and the expanded exchange's indented
  sections. Sections are tinted with **ChatGPT's own accent color** — the one
  from Settings → General → Accent color (blue, green, purple, …), read live
  from ChatGPT's `--theme-entity-accent` token so it tracks the setting and
  falls back to the classic green `#10a37f` if that token ever disappears (the
  **Default** accent is mapped to ChatGPT's neutral gray `#8f8f8f`, since
  ChatGPT keeps its accent token blue for Default and only the picker swatch is
  gray) — to set them apart from ChatGPT's own gray rail; the exchange level
  uses a theme-following **black/white accent** by default so the two levels
  read at a glance (both configurable via `sectionColor` / `exchangeColor`).
- **Native coexistence:** ChatGPT's own rail is detected by its tick markup (it's only
  added to the DOM on hover, so detection runs from the mutation observer and a
  pointer-move check near the right edge). Once seen, this rail offsets left by a
  distance measured from the native rail's own geometry, so the two never overlap.
- **Scroll-spy is plain geometry** (no `IntersectionObserver`): virtualization
  unmounts nodes without exit events and remounts fresh ones, which strands
  observer-based state. A capture-phase scroll listener + `requestAnimationFrame`
  finds the exchange/section under the reading line (~1/3 down the viewport);
  zero-height unmounted shells resolve ties correctly. The accordion swap is
  debounced (`accordionDelayMs`) and frozen while the pointer is over the rail/popup.
- **Jumping** animates `scrollTop` itself against the real scroll container (ChatGPT's
  container ignores native smooth scrolling), then **re-aims and settles**: mounting /
  unmounting neighbours shifts positions mid-flight, so it re-measures after each pass.
  Jumps into unmounted content go shell-first, then wait for the content to mount and
  finish on the exact heading. ChatGPT mounts only on **trusted user input** (a real
  wheel tick — programmatic scrolling and synthetic events are ignored), so the last
  step completes on your first nudge.
- **SPA navigation** (switching conversations changes the URL without a page load) is
  handled by patching `history.pushState`/`replaceState` plus a `pathname` diff, with a
  full teardown (including the cache) so nothing leaks across conversations.

## Known limitations

- An exchange that has never been on screen shows a *"Prompt N …"* placeholder label
  (ChatGPT's virtualized rendering means the text simply isn't in the DOM yet); it
  fills in the first time you scroll near or jump to it.
- Jumping into never-mounted content lands on the exchange and needs one real wheel
  nudge before the section-precise part completes (ChatGPT ignores programmatic
  scrolling as a mount trigger).
- Sections of a collapsed exchange aren't listed until it's expanded (click it, or
  scroll into it).
- May need selector updates if ChatGPT changes its conversation DOM or composer.
- Hidden on narrow viewports and when the right gutter is too small to clear the
  message column.
