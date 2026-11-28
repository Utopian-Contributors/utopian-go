# UtopianGO — the app

**Status:** Draft
**Author:** Ludwig Schubert
**Created:** 2026-09-25
**Updated:** 2026-10-15

## Summary

UtopianGO is one small web app for three things people do online: search the web, post to
a timeline, and chat. It ships at UtopianGo.com as a few static documents over a thin
Express server, with a Solana wallet built in so people can pay each other and trade.
Every page is built to load in one round trip on a bad connection and to look like the
browser it runs in.

## Motivation

Most people who could use this are on a cheap phone, a metered plan, a train, or a VPN
hop. A superapp usually means a large client, an account wall, and a design system of its
own. Each of those shuts someone out.

The intention behind the product:

- **As little data and UI as can be built.** Fewer bytes reach more people. Fewer controls
  are learned faster. A feature that cannot be made small does not ship.
- **Profile pictures keep their own shape.** A face is not cropped into a circle. Each
  picture keeps the outline its owner gave it, so the timeline reads as individual people,
  not identical tokens.

The engineering follows from that:

- **The most maintainable and efficient implementation wins,** even when it is the less
  clever one.
- **Little to no syntactic sugar.** No explanation comments, and no long or unnecessary
  logs in scripts.
- **Do more with less.** Use browser-native fonts, styles and controls, and add only as much
  branding as it takes for the app to feel familiar and usable.

## Design

### Architecture

```mermaid
graph LR
    subgraph Browser
        S[index.html + app.js<br/>Search]
        W[wallet.html + wallet.js<br/>Wallet]
        P[social.html + social.js<br/>Timeline, profiles, chat]
        L[lazy bundles<br/>swap.js · connect.js · qr.js · login.js]
    end
    subgraph Server["Express (src/server.ts)"]
        API[/api/*]
        SOC[/api/social/*]
        ST[static, precompressed]
    end
    S & W & P --> ST
    S --> API
    W --> API
    P --> SOC
    API --> BR[Brave Search]
    API --> HE[Helius RPC]
    API --> JU[Jupiter]
    SOC --> PG[(Postgres)]
    SOC --> FS[(photos on disk)]
```

There are three documents, and each is a static file. Nothing that depends on who is
asking is rendered into HTML, except the price strip that the server injects into
`index.html`, and on a results page, the ad for its query. Each document inlines its own stylesheet and loads exactly one bundle.
Anything that is only needed after a click is a lazy bundle.

| Surface | Path | Document | Bundle | Lazy |
|---|---|---|---|---|
| Search | `/`, `/?q=` | `index.html` | `app.js` | `swap.js`, `connect.js`, `qr.js`, `login.js` |
| Wallet | `/wallet` | `wallet.html` | `wallet.js` | `connect.js`, `swap.js`, `qr.js`, `keys.js`, `rows.js`, `login.js` |
| Social | `/social/*` | `social.html` | `social.js` | `qr.js`, `chat.js`, `rec.js`, `rail.js`, `ads.js` |
| Games | `/games` | `games.html` | `games.js` | — |
| Pinball | `/pinball` | `pinball.html` | `pinball.js` | — |
| Snake | `/snake` | `snake.html` | `snake.js` | — |
| Fruit Slots | `/slots` | `slots.html` | `slots.js` | — |
| Shotgun | `/shotgun` | `shotgun.html` | `shotgun.js` | — |
| Rally | `/rally` | `rally.html` | `rally.js` | — |

**Each section is its home tile's colour.** The app is iOS's system palette, and the pages a
home tile opens wear that tile's colour: the wallet brown, Social blue, the games list and every
game red. By day the wallet's and Social's pages (and the feed) are white, and the colour is in
three places: the tint (links, what is chosen, a filled button), the header, a mesh of the
tile's colours edge to edge with white on it (`--mesh-*`), and a pale glow of the same mesh under
the header that fades into the white. After dark, and on the games in either theme, the page is
the colour instead, a ramp of solid shades of its one hue with a job for each, as iOS draws an
app in its own colour: the header (and Social's tab bar) in the tile's vivid shade, the page a
deep one under it, cards, fields and chips a step lighter, a press or the segment on show
lighter again, a sheet between page and card; what is chosen is white with the deep shade as its
label, text is white and its second ink 78% of it, which clears 4.4:1 on every shade. The
wallet's filled buttons stay green, where green means buy; elsewhere a filled button is the
tint by day and white after dark.
The document says which section it is (`data-sec` on `<html>`, read by `client/base.css`; the
games' sheets hold their red themselves). The login page wears the colour of the page it is
gating, from `?next=` (`renderAuth`), and is neutral when it gates nothing. The header's Wallet
and Get Social buttons are always their tile, small. A tap on a tile grows it over the screen,
settling into the section's colours (the header's mesh by day, the deep page after dark) before
the page loads (`client/js/tilezoom.js`), so the
colour it ends on is the page; where the browser does cross-document view transitions the page's
content fades in over it. With reduced motion asked for, the tile is a plain link.

**The wallet is an account's only.** Signed out, `/wallet` answers with a redirect to the login
page (`src/server.ts`), which comes back to it once someone is in. A session that ends while the
page is open, or a copy the service worker kept, sends the page there itself
(`client/wallet/main.js`); offline, the session kept on the device still counts as signed in.

**Games** is the home page's third row (a game controller, skeu-icons' `gamepad-2`, `ic-games`,
also the tab icon of the games page and of every game). It opens the games list: Back, then a big header on the red (**Games** large and a How
rewards work pill down to the rewards), then, on the panel under Play, the games laid out as the home page's tiles, as wide as home's column
(584px) with its 104px rows: Fruit Slots the tall tile spanning four rows on the left,
Pinball, Snake, Shotgun and Rally one row each on the right. On a phone (620px and narrower) it is one
column, each game a full-width row and Fruit Slots two rows tall. Each tile has its name and a line about it, in its own colour
with its mark large in the corner: Fruit Slots in grape purple over a tilted pattern of the reels'
fruit (`slots-fruit.svg`, a tile of eight `st-*.svg`) that fades out under the words,
Pinball in its
table's felt green with a pair of flippers and the ball (`ic-flippers.svg`, drawn by hand in the
skeu-icons manner, as the package has no flipper), Snake in amber under its apple (`ic-apple`), Shotgun in
gunmetal under a pair of red shells (`ic-shell.svg`, drawn by hand in the skeu-icons manner), and
Rally in sky blue under a red rally car (`ic-car.svg`, drawn by hand the same way). The
marks are linked with their content hash and kept by the worker for good (`TILE_MARKS`), like
the games themselves. The screenshots (`game-*.webp`) are no longer shown on the list. Its sheet is inlined; its one script, `games.js`, only keeps it offline. It lists five games. Under them, **Rewards**: a teal card saying
what each game's credits or places buy (Fruit Slots: a fruit status per 1,000; Shotgun: a badge
per 10,000 banked; Rally: cars for its coins, and a badge per 2,500 banked; Snake and Pinball: a top-ten place's badge); the whole card opens the Shop
(`/social/shop`).

The games list is offline first, and so is every game on it. `games.js` registers the service
worker and, on a first visit, hands it the page (`ugSeed`, as the games do); and the worker's
install fetches `/games` and each game's page (its `GAMES`), with the bundles and pictures they
name, alongside the three shells. So once the worker is in, the list and the games open with no
network, visited or not. The worker's caches age everything else out as more arrives, but never
the games' pages, bundles or pictures, so a game nobody opened for weeks still opens on a plane;
a game's next bundle replaces its last instead. Each game registers the worker the same way
(`client/games/offline.js`).

**Pinball** is the first game, and like the list a
page anyone may open signed out. Its Back goes where the visitor came from, else to `/games`. The page is flat, in the app's palette: a header with Back
and the score, the points to the next mark under it, the table edge to edge under it (the balls left
resting on its apron, right of its name, an empty dimple for each one played and the one in play), and two flat buttons along the
bottom edge (or Z and /); either button also pulls and lets go of the plunger. On a wide screen
the table is as tall as the window, with the leaderboard at its right; on a phone the
leaderboard shows over the table between games. Only the table is drawn as a solid thing: a
cabinet in perspective (`client/pinball/render.js`) over a rules engine of its own
(`client/pinball/table.js`): a vine ramp that climbs a temple ladder of awards (jackpot, ball
save, extra ball, multiball), mushroom bumpers powered by the G·O·! lanes, drop targets that
step a ×2–×10 multiplier, stand-up targets, a spinner and orbit, a kickback, skill shot, timed
quests that promote a rank, and an end-of-ball bonus. Its bundle is not held to the first-flight
budget; its document is.

Pinball is offline first. It registers the service worker itself and, on a first visit, hands it
the page and its bundle (the same `ugSeed` message client/offline sends), so once loaded it opens
and plays with no network. Scores live on the device (`ug.pb`: its ten best games), and that is
the list the page shows first. No page posts a score: a game reaches the shared board only by
being **played live** (see Live games below). The board itself is kept as last read (`ug.pbb`) and shown
with its date when offline: a board the worker answered from its copy carries that copy's
`ug-at`, and only a fresh answer (or a copy the server confirmed with a 304) counts as live. The
server keeps one row per account in `pinball`, its best. The scores, the board and its painting
are shared with Snake (`client/games/scores.js`, `board.js`), each game under its own keys and route.
Neither shows a "Best": both race the score through tiers instead (`board.js` `nextPlace`). Each
tier ends at a mark to beat, the player's own best (this device's or the account's, as it stood
when the game began) or a place on the board (their own row left out), and a bar fills toward it
with the points left beside it ("41 to best", "120 to #7"). Passing a mark fills the bar,
flashes it, and the next tier's starts from empty. On a phone the count and the bar are a row of
their own under the header, which has no room for them; on a desktop both are in the score's card.

**Snake** is the second game, as open as pinball and offline the same way: its page and bundle
are precached, its scores live on the device (`ug.sn`, the board as last read `ug.snb`), and a
game reaches the board, a `snake` table with one row per account, only by being played live.
Its rules are `src/social/snakeRules.ts`, shared by the page (`client/snake/game.js` wraps them)
and the server, which replays every live game from them. The page is pinball's: Back, the device's best and the score in the header,
the board under it, the leaderboard over the board between games on a phone and beside it on a
wide screen, with a Play button. The board is a fixed 15 by 23 grid, the same for everyone, so
every score on the board was played on the same one; drawn square-cornered, checked, in the
system's light or dark, the snake the logo's green with yellow eyes and the apple skeu-icons'
`apple` (`ic-apple.svg`, read into the bundle as text so it needs no request offline)
(`client/snake/render.js`). The rules are the retro ones (`client/snake/game.js`) but for the
walls: one cell a step, an apple grows it by one, scores 10 and speeds it up (170 ms a step down
to 80); off one edge it comes in at the opposite one, so only its own body ends the game. Two
quick turns inside one step both land, and can never add up to reversing into its neck. It is
drawn as one body part of the way through its step, so it slides from cell to cell and its tail
draws out of the cell it leaves; that puts the picture up to a step behind the rules, which is
what makes a turn show at the next cell's centre, where it happens. An apple eaten shrinks under
the head as the next grows in, and the first step comes at once, so a swipe sets it off. The server refuses a score that is not a multiple of 10 or is more than a full board's
worth (3,420). A phone steers by swipes anywhere on the page, a stroke that turns again without
lifting; a keyboard by the arrows or WASD, with Space or P to pause. A swipe or arrow starts a
game in its direction. Leaving the page pauses it; a tap or a direction goes on. For the moment
the snake blinks as it dies nothing starts another game, so a swipe still under way cannot.

**Live games.** Signed in and online, every Snake and Pinball game is played under a session
(`src/social/play.ts`, `client/games/live.js`): opened before the game starts, synced every two
seconds while it runs, closed when it ends. The header shows **Synced** (a green dot) while the
session is open and every sync answered, **Offline** otherwise: signed out, no network, or a game
that stopped counting. Only a game synced from first step to last goes on the board; one that
misses a sync (more than 8 s apart, unless paused) plays on and counts on the device alone.
Pausing (P, or the page hidden) is said at once, so the wait is no missed sync, and time paused
buys no steps.

- **Snake is replayed.** The session hands the page a seed (`apples`; `seed` is scrubbed from
  every answer by guard.ts) from which both sides place the apples (`seeded`, sfc32, integer
  arithmetic only, so browser and Node agree). Each sync carries the steps taken (`k`) and the
  turns since the last (`t`, `"12u40l"`: up at step 12, left at 40); the server plays the same
  steps by the same rules, so the score is the replay's. Refused: a turn back on itself, turns
  out of order, steps after the snake died, an end before it died, a score that is not the
  replay's, and steps faster than the snake moves (the replay's least time, against the time
  played, with 1.5 s for latency).
- **Pinball is bounded.** Its physics cannot be replayed on the server (floating point differs
  between engines), so the score is held to the table's limits: whole tens, only up, at most a
  ×10 jackpot (60M) plus 1M a second within a sync window, and 400k a second on average over
  the game. A forged score can still pass inside those bounds; a Snake score cannot.
- **Cheap to run.** Sessions live in the process's memory, a few hundred bytes each, one per
  account (a new one ends the old), swept once quiet, at most 5,000. Nothing is written per
  sync; a sync's answer is `{score}`. A restart forgets the sessions, and the games then in play
  simply do not count.
- **Places and badges.** When a live game ends, its score goes on the board if it is the
  account's best, and the account's place is counted. A place in the top ten unlocks that
  place's badge in the game's set and every commoner one, for good (`unlocks`, `bd:<id>`): #1,
  #2, #3, #4–6 and #7–10. Snake's are snake heads (Golden Cobra, Ruby Viper, Emerald Mamba,
  Sapphire Python, Garden Snake), Pinball's mushrooms (Golden Mushroom, Fly Agaric, Amethyst
  Cap, Blue Bumper, Porcini), `bd-sn1…5.svg` and `bd-pb1…5.svg`, drawn by hand. Only a game's
  end decides it, so a better place later unlocks the rarer ones, and dropping off the board
  takes nothing away. The boards held unchecked posted scores before; they were cleared once,
  at deploy (`schema_steps` `boards-synced`).
- **Worn in the game.** An equipped snake badge colours the snake, body and eyes, and an
  equipped mushroom badge the pinball bumpers' caps (spotted or not, as the badge is drawn;
  the G·O·! power levels brighten that colour rather than change it). `shop.ts SNAKE_SKINS`,
  `MUSHROOM_SKINS`. A board's answer carries the viewer's `badge`, kept on the device
  (`ug.bd`, `client/games/skin.js`) so an offline game wears it too; with no one signed in,
  the games draw themselves as ever.

```
POST /api/social/<game>/start              → {id, apples, every}     snake | pinball
POST /api/social/<game>/sync {id, k, t, d?, p?} (snake) | {id, s, p?} (pinball) → {score}   409 {broken} once it stops counting
POST /api/social/<game>/end  {…the last sync} → {score, best, rank, unlocked, top}
```

**Fruit Slots** is the third game: three reels of the Shop's ten fruit statuses
(`st-<fruit>.svg`), one line across the middle. Unlike the others it is **played on the
server**: the page asks for a spin and is told where the reels stopped, so it never decides a
result and no route takes a score. The rules are `src/social/slots.ts`, bundled into the page
too; the draw is `src/social/slotDraw.ts`, server only.

- **A balance.** 100 credits to start; each spin stakes 5, 10 or 25 and pays the bet times the
  line: three of a fruit ×10 (In the Limelight) up to ×500 (Top Banana), two cherries anywhere
  ×4, one cherry the bet back. Each reel holds 31 stops in a fixed order, the commoner fruit
  more often. Over every line it pays back 93.9% and pays something on 42% of spins. The
  balance is kept from visit to visit, with no cashing out, until it is too small for the
  smallest bet: then the game is lost, and a fresh 100 comes once a day (UTC). The board is
  each account's highest balance (`slot_games.peak`), written as a spin reaches it.
- **Statuses for credits.** Every 1,000 credits buy one fruit status (`/slots/buy`), for
  oneself (`unlocks`, `st:<fruit>`) or as a gift: a prize (`slot_prizes.item`) the other person
  unlocks free in the Shop. Not a status one has, nor one given to someone who has it or has it
  waiting. Spending a balance below the smallest bet ends it, as losing does. From 100, a
  balance reaches 1,000 about one time in 40 at a bet of 5 and one in 20 at 25.
- **Deterministic and checkable.** A game draws a 32-byte secret when it starts; spin n stops
  where HMAC-SHA256(secret, `spin:n:round`) says, each reel from four bytes, values past the
  last whole multiple of 31 passed over so every stop is equally likely. The page has the
  secret's SHA-256 (`commit`) from the start and the secret itself (`secret`) once the game is
  lost, so every spin can be replayed.
- **Safe against replays and races.** A spin carries `n`, the spins the page has seen; the
  game row is locked while it is played, so a spin sent twice, or five at once, is played once.
  One open game per account (a partial unique index); a buy locks the game too, so two buys
  with credits for one buy one. Same-origin only.
- **The page.** Back, Synced or Offline, the best and the credits in the header; a bar to the
  next 1,000; the reels, a white window (graphite after dark) whose middle row is the line, lit
  gold on a win, one picture per stop that only ever moves, so the fruit at rest is the fruit
  played; the bet as a segmented control; Spin (Space or Enter; 1–3 pick the bet); Buy a status
  (a sheet of the ten, For me or A gift); Pays (the table, and the commit or secret). Signed
  out, the board and Log in to play. Its calls are `no-store`.

```
GET  /api/social/slots                  → {top, best, signed, name?, game?, left?, resets?, statuses?}
POST /api/social/slots/new              → {game, left, resets}      the open one if any; 429 past today's fresh start
POST /api/social/slots/spin {bet, n}    → {game}
POST /api/social/slots/buy {status, for?} → {game, gift, statuses}
POST /api/social/shop/prize/<id>/unlock → {pack, owned, prizes}
POST /api/social/shop/prize/<id>/give {to} → {to, prizes}
```

**Shotgun** is the fourth game: a wheel of fortune, then zombie waves. It is played on the
device, offline first like the others, and needs no account; it has no shared board. Its
credits are its own, not Fruit Slots'.

- **The wheel.** Twelve equal segments: three guns to start the next game with (Shotgun, SMG,
  Rifle, each with twice a crate's ammo; one spin in four), six of credits paid at once (+5,
  +5, +10, +10, +20, +40), and three multipliers on the credits the next game earns (×1.5, ×2, ×3, multiplying
  one another). The first spin before each game is free; each spin after it costs twice the
  last (20, 40, 80… credits). The guns and multipliers won are the **kit**, spent on the next game,
  and the prices start over then.
- **The waves.** A grass field with five explosive barrels and, in its middle, a square stone
  fort (36 units a side, the field's short side being 100) with an 11-unit doorway in the
  middle of each wall. The player starts inside it. Nothing walks or shoots through a wall:
  a zombie with a wall in its way heads for the doorway that makes the shortest way round,
  then through it. Barrels are never laid in front of a doorway. They
  walk and aim apart. On a desktop, WASD or the arrows walk and the mouse aims, shooting while
  held down. On a touch screen there are two thumb-sticks, fixed low on the field,
  in from its sides and above Place turret and the health bar, and always shown: the left one walks, the right one
  turns the gun as it leans and shoots while pushed most of the way out (its knob red),
  stopping when let go, its knob back in the middle. A thumb takes a stick by landing near it
  (within about two and a half rings); one landing elsewhere does nothing. Barrels and crates
  are never laid on or about a stick. Zombies come in from the edges, 5 + 3 per wave of them, faster
  each wave, and bite on reaching the player (100 health). A shot barrel blows up everything
  within its blast, the barrels near it a beat later, and the player too if they stand close;
  the barrels are laid again each wave. From the second wave, gun crates drop now and then,
  taken by shooting one or walking over it; a gun out of ammo goes back to the pistol. From
  the third wave a share of each wave is **blue** (15% more each wave, at most three in four):
  bigger and with stamina growing with the waves (5 hits at the third, 12 by the fifteenth).
- **Heavier guns.** Later waves add a tier each to what crates hold, announced as the wave
  starts and arriving in a crate of its own: the **minigun** from wave 4 (spins up while held,
  320 rounds), the **railgun** from wave 6 (a beam across the field to the first wall, through
  every zombie on it and setting off barrels, 14 shots), the **rocket blaster** from wave 8
  (rockets blow up where they land, hurting the player close by, 12 rockets) and the
  **laser** from wave 10 (5 cells: held, a cell charges for about a second, then burns a beam
  to the first wall, a railgun's strength held on (40 a second, setting off any barrel it
  touches), for as long as it is held, up to 2.5 seconds; let go, the beam stops and
  the cell keeps what is left). These tiers never come from the wheel. Their crates ring
  orange.
- **Sentry turrets.** One crate in four holds a turret instead of a gun. Taken (shot or walked
  over), it is carried, two at most, until placed: Place turret (or E on a desktop), then a
  press on the field puts it there, with a see-through preview of it and its reach (34 units),
  red where it cannot stand (walls, barrels, crates, another turret, off the field); Esc or
  Cancel puts it away. A placed turret turns to the nearest zombie in reach it can see past the
  walls and fires once facing it, a round every 0.32 s; its rounds are for zombies only, never
  a barrel or a crate, and its kills pay credits like the player's. After 60 rounds it falls
  apart. At most three stand at once; a fourth replaces the oldest.
- **Better turrets.** Later waves add turret tiers, each announced and arriving in a crate of
  its own (stencilled TURRET with the tier under it): the **minigun turret** from wave 5 (three
  barrels, a round every 0.075 s, 260 rounds, reach 38) and the **dome turret** from wave 7 (a
  minigun turret, 320 rounds, under a glass dome 10 units across). A dome keeps zombies out
  (the player can stand inside); those pressed against it gnaw it, 4 a second (a blue one 6),
  from a strength of 150, shown as a ring round it, until it goes down, leaving the turret.
  Of two turrets carried the better is placed first; taking a third leaves the weakest.
- **Biohazard.** From wave 9 a crate (stencilled BIOHAZARD) may hold a biohazard, carried and
  placed as a turret is. It fires nothing: for 20 seconds it breathes a green cloud (15 units
  across from it, not through walls), and a zombie that enters it is infected. An infected
  zombie (tinted sickly, in a pulsing haze) loses 0.55 health a second until it dies, a kill
  that pays as any other, and passes the infection to zombies it brushes past.
- **Crates in lots.** From wave 5, crates come several at once, every 13–19 seconds once at most
  one is left on the field: a gun, a turret (or biohazard) and a **health crate** (white, a red
  cross), which fills the player's health back up; from wave 10, a second gun.
- **Credits, the one count.** There are no points: the header shows only credits, the wheel
  pays and costs them, and a game earns them. A zombie is 1 credit, a blue one 3, a cleared
  wave n is n. A game's credits are multiplied by the kit's multiplier and banked when the
  zombies win. Signed out (or with the server out of reach as the page opens), the device keeps
  the credits, the kit, the most one game has earned and the best wave (`localStorage` `ug.sg`).
- **The bank.** Signed in, the credits are the account's (`shotgun_banks`, rules in
  `src/social/shotgun.ts`, shared with the page). The wheel is spun on the server, which says
  which segment it stopped on (`n`, the spins seen, so a spin sent twice is played once). A
  game is played under a live session (`games/live.js`, Synced or Offline in the header), synced
  with the wave and the credits before the multiplier; its first sync spends the bank's kit.
  The waves cannot be replayed, so a game is bounded: the wave only climbs, never sooner than
  its zombies could arrive (`reachMs`), and the credits only climb, never past every zombie so
  far blue and the wave in play cleared (`maxEarned`). At the end they are banked times the
  kit's multiplier. A game that falls out of sync banks nothing. Device credits never move to
  the account.
- **Badges for credits.** Five Shotgun badges (Crosshair, Danger, Zombie, Buckshot, Biohazard;
  `bd-sg1…5.svg`, drawn by hand) cost 10,000 banked credits each, bought in the Shop
  (`unlocks`, `bd:sg<n>`, how `shotgun`).

```
GET  /api/social/shotgun                 → {signed, bank?: {credits, most, bestWave, spins, kit}}
POST /api/social/shotgun/spin {n}        → {segment, bank}         409 {bank} when n is stale
POST /api/social/shotgun/start           → {id, every}
POST /api/social/shotgun/sync {id, w, e, p?} → {score}             409 {broken} once it stops counting
POST /api/social/shotgun/end  {id, w, e} → {banked, wave, bank}
POST /api/social/shotgun/buy {badge}     → {bank, items}
```

**Rally** is the fifth game: one, three or five laps of a 3D course, from a standing start, as
fast as they can be driven. Like the others it is a page anyone may open signed out, offline
first.

- **The courses** (`src/social/rallyTrack.ts`, shared by the server and the page), picked
  between races with the laps:
  - **Countryside**, about 4.4 km: rolling hills, bumps, a chicane with a crate at each apex, a
    banked hairpin, a loop, two jumps over gaps (the second leans as it leaves, so the car rolls
    in the air), and boost pads.
  - **Mountains**, about 4.9 km: through a tunnel onto a three-lane highway, out through
    another, then up a pass by two switchbacks, a jump off the top, a long descent and a
    chicane. Peaks all round, the tall ones snow-capped, and pine forest.
  - **Desert**, about 4.8 km: dunes, a jump over a dry wash, through a mesa onto a highway and
    out through another, a chicane and a second jump, past two oases (a pool, grass, palms, mud
    houses whose windows light up at night). Mesas in bands of red, dunes, cacti, scrub; palms
    along the start.

  Each is laid out as a list of pieces (straights, bends, hills, jumps, a loop, tunnels,
  highways), closed by a generated bend home to the line, and built into a centreline sampled
  every metre, each sample with the road's frame. The page draws it with its own small WebGL
  renderer (`client/rally/gl.js`, `scene.js`, `lands.js`): asphalt, kerbs, barriers in the
  course's paint, the bank the road sits on, a chequered gantry, what grows on the ground, coins,
  boosts and crates. A **highway** has three lanes (two dashed lines, white edge lines, concrete
  barriers) and green sign gantries. A **tunnel** is bored through its mountain or mesa: tiled
  walls, a dark vault, a strip of lights each side of the crown, a concrete portal in a cliff at
  each mouth. Driving into one, the day outside dims and the tunnel's lamps and the car's
  headlights come up.
- **Highway traffic** (`client/rally/traffic.js`, stepped with the race, seeded from the course
  so every race meets the same traffic). Cars keep to their lanes, faster on the left (19 to 31
  m/s, slower than the racer), slow behind a slower car (or the racer) and pull out to pass
  when the lane beside is clear. They come on out of the tunnel before the highway and leave
  into the tunnel after, only where the racer can't see them come or go. Nosing into one, or
  leaning on it, is a bump that costs speed; ramming one at more than 12 m/s, or swiping it
  across at more than 8, totals the car.
- **Day and night** (`client/rally/world.js`). Night is the device's dark mode, followed live.
  The renderer lights each frame by a look: the sky's light from above and the ground's bounce
  from below, a sun or a moon, fog into the horizon's colour, and things that shine on their
  own (lamp heads, lit windows, car lights). By day a warm, low sun under a sky that fades to a
  hazy horizon. By night a dim moon, stars, dark-blue fog, street lamps every 42 m along the
  course (none on the loop, near the jumps or in a tunnel) whose warm pools light the road (the eight
  nearest the car light each frame), the car's headlights lighting a cone of road ahead, and
  the loop lit by studs down its middle and strips along its sides, with softer lights hung
  inside it. Car lights work by day and night: tail lights brighten when braking, and at night
  headlights and tail lights shine. Round the course, two country roads with villages of
  houses (windows lit at night, glass by day), their own lamps, and traffic going both ways.
- **The car** (`client/rally/car.js`, fixed 120 Hz steps). On the road it is held in the road's
  terms (how far along, how far across, which way it points), which carries it round the loop
  and over every crest. It leaves the road when the road can no longer push on it (a crest
  taken fast, the loop's top taken slow, a jump's lip) and flies free under gravity, turning as
  it was when it left; in the air the stick rolls and pitches it. It lands if it is the right way
  up and not too hard. On its roof, rolled, down too hard, into a barrier or a crate too fast,
  it is **totalled**: the race stops, the wreck tumbles to rest and the camera circles it. Off
  the course (into a gap, over a barrier) it is put back a run-up before where it left.
- **Boosts.** Pads on the road push for a moment. Boost canisters on the course are collected,
  two at most, and fired at will (Space, or the boost button).
- **Controls.** On a touch screen a stick (steer; pulled back, brake and reverse; in the
  air, roll and pitch), a round boost button over the pedal (lit, with the boosts carried on its
  corner; grey with none) and a gas pedal. On a keyboard the arrows or WASD,
  Space to boost, R to restart, Esc to pause; no controls are drawn.
- **Laps and credits.** Every coin is a credit, and the coins and boosts come back each lap;
  finishing pays 25 more. A finished three-lap race pays its coins and bonus ×1.5, a five-lap
  race ×2 (`LAP_MODES`, `earnedBy` in `src/social/rally.ts`); a race not finished keeps its
  coins at face value. The HUD shows the lap in a longer race. Signed out (or with the server
  out of reach as the page opens) the device keeps the credits, the cars they bought, the
  chosen car, the course and laps picked, and its five best times on each board
  (`localStorage` `ug.rl`). Signed in, the credits are the account's (`rally_banks`): a race is
  played under a live session (`games/live.js`) whose first sync names its course and laps
  (`m`, `l`; fixed from then on), synced with the checkpoints passed (sixteen to a lap,
  counting on round the laps) and the coins taken; none sooner than a car flat out could get
  there, no more coins than lie before the next checkpoint. A finished race's time is the
  page's own clock, which has to agree with the time the server saw it take, less the
  network's trips. Its credits are banked even if it was totalled, and a finished race goes on
  its board (`rally_races`, each account's fastest per course and laps; the first board's laps,
  from before there were courses, are the Countryside's one-lap board).
- **The store.** Six cars, each a body style drawn from what defines its kind of car (lofted
  in `client/rally/scene.js`): Rally Red (free) a WRC hatch with a roof scoop, a roof wing, mud
  flaps and spot lamps; Sky Blue a fastback coupe with a ducktail; Lime Rush a GT3 racer with
  widebody arches, louvres, a splitter with dive planes and a swan-neck wing; Sunset and Gold
  Rush hypercars, cab-forward under one arc of canopy, with shoulder intakes, a full-width wing
  and a deep diffuser; Midnight a Le Mans prototype, its fenders proud of a narrow tub, with a
  shark fin and a balance-beam wing. They cost 150 to 2,000 credits, and a buy takes a second
  tap. Each tile shows its car in 3D (one off-page WebGL canvas draws every tile), standing at
  three-quarters and turning while hovered or focused; on a touch screen the car being driven
  turns. Cars bought with banked credits are `unlocks` (`car:<id>`, how `rally`). The badges
  (Checkered Flag, Steering Wheel, Speedometer, Rally Tyre, Trophy; `bd-rl1…5.svg`, 2,500 banked
  credits each, `bd:rl<n>`) are sold in the Shop, which the store links to.
- **The ghost.** The device's best race on each board is recorded (twenty times a second for a
  lap, ten for a longer race; `ug.rl.g` for the Countryside's one lap,
  `ug.rl.g.<course>.<laps>` for the rest) and, with the toggle on, driven again beside the car,
  see-through. Each checkpoint shows the gap to it.
- **The board.** One for each course and number of laps: the device's best times on it, then
  everyone's top ten, fastest first.

```
GET  /api/social/rally?c=&l=                     → {course, laps, top: [{name, ms}], signed, best?, bank?: {credits, items}, badge?}
POST /api/social/rally/start                     → {id, every}
POST /api/social/rally/sync {id, k, c, p?, m?, l?} → {score}         409 {broken} once it stops counting
POST /api/social/rally/end  {id, k, c, t?}       → {earned, ms, course, laps, bank, best, rank, top}
POST /api/social/rally/buy  {item}         → {bank, items}         item: car:<id> or bd:rl<n>
```

Every page wears the same header as search: the wordmark, the search field, and the
account control. Signed in, the control is a **Wallet** button (a small pill with a wallet
mark and the word) and then the username, which opens My Profile. Signed out, the Wallet
pill is a **Log in** pill (a person mark) to the login page, followed by
**Get Social** (except on Social itself). Social remembers the name in `localStorage`
(`ug.me`), so search paints it without a request. Log in is always the Social account; the
trade dialog connects a browser wallet only for visitors without one.

**Accounts.** A browser can be signed in to up to six accounts at once. Signing in to another
keeps the one before it in `soa`, a signed httpOnly list beside the `soc` session cookie
(`src/social/auth.ts`), each entry carrying its epoch, so a logout or recovery elsewhere still ends
it. On Social and the wallet page the last header button is **Accounts** (a long press on My
Profile opens it too): an iOS sheet (`client/js/accounts.js`, in the login bundle) listing them with
a check on the one in use, a tap to switch, Add Account (the login page with `?add=1`, which
shows it to someone already signed in), Edit to remove one from
this device, and Log Out, after which the next held account carries on. A switch reloads the page.

Logging in and creating an account are pages, not dialogs: `/login` and `/register`
(`client/auth.html`), with recovery a mode of `/login`. Every Log in button, in a header or on
a page, goes to `/login?next=` the page it was pressed on (or the page it was opening, for a
Social tab that needs an account), and the page comes back there once someone is in; Create
account on it is `/register` with the same `?next=`. The only dialog left in `login.js` is the
passkey step that holds an account without one (`setupPasskey`).

Messenger is part of Social: one more tab and one more route in the same document, with
its own lazy bundle (`chat.js`), served by the same API and stored in the same database.

On a screen wider than 900px, Social's tabs (Timeline, Friends, Messenger, Notifications,
My Profile, Advertise) are a column at the left, icons alone up to 1100px. Advertise, a magic wand, is
there only: a phone has no tab for it, and the search home has an Advertise pill above its
footer on wide screens only. The timeline, and a post opened from it (so the
post stays in the column it was read in), then have a column at the right:
**Friends to add** (whoever posted most in the last 30 days, less the viewer and the people
they already added) and **Trending assets (N)** (the top five of the wallet page's Trending
list, its length in the heading, and **See all** to the wallet page). That column is its own bundle, `rail.js`,
and neither it nor its data is fetched on a phone, where the tabs are a bottom bar and there
are no side columns.

Under the composer, the timeline's filters: **All / Friends** (the people you added, and
you), **Saved**, **Images** and **Audio**. Images and Audio start on; turning one off leaves
out every post that carries it, a re-post judged by its original. The choice is kept per
device (`ug.feed`). The server does the filtering, so every page infinite scroll fetches is
already filtered, and each combination is a range on its own index: `posts_at_id` and its
partial copies without photos, without audio, or without both; `posts_by_at_id` per friend;
`saves_by_post` for Saved.

**Replies.** A reply is a post of its own (`reply_to`, and `root`, the post its thread
started from), so it is on the timeline, a profile, Saved and the filters like any other.
It carries what a post does (words, up to four photos, a voice memo, $TICKER cards) without
the ten-minute wait, and a post takes 100 of them. A reply to a
re-post answers the original. On a timeline or a profile a reply is drawn under the post it
answers, and under the thread's first post as well when it is further down than the first
reply. A line runs from each face down to the next, broken where posts between two were left
out. A post's page shows the thread above it (the nearest 30, after the first post), the post,
the reply box, then its replies, oldest first, and opens scrolled to show the post and the box.
The reply box is the timeline's composer (`compose.js`, fetched beside the post when signed
in) with Reply for Post and no rule under it. On a phone the bottom tabs go on a post's page:
the reply box takes their place along the bottom of the screen, rides up on the keyboard, and
Back stays along the top.

**Line breaks.** A post or a reply keeps its line breaks, with one empty line between
paragraphs at most; within a line, spaces collapse as before. In a composer Enter starts a
new line and Cmd or Ctrl with Enter sends. Line breaks alone are no post: the button stays
off and the server answers "Write something."

**See more.** Posts and replies hold 4,000 characters. Past 256 a card shows the words up to
the last space before that, then **… See more**, which opens the rest in place. A post open
on its own page is shown whole.

### API / Interface

#### Pages

```text
GET /                         search home; beside its logo, Notifications and Settings buttons,
                              each opening an iOS sheet (client/prefs) whose options open in place:
                              each app's alerts on this device as switches; the passkey, the
                              recovery phrase, the wallet's address, the accounts on this device,
                              Log Out, Terms and Privacy
GET /?q=<query>&lang=<code>   results; tabs: Web, Images
GET /?q=<sym>&buy=<mint>      results with the buy dialog open (wallet in-app browsers, QR hand-off)
GET /search?q=                302 → /?q=
GET /wallet                   left: the token lists + search. centre: the total, centred, with
                              History under it, its line over 1H/24H/1W/1M (a line per kind
                              beside it, with three kinds or more), Receive/Send/Swap, the
                              holdings (each with its balance, abbreviated, and its profit
                              against its average entry); then Recently viewed (a card per
                              token opened, newest first, kept in the browser), Movers (cards,
                              busiest 24h volume first) and New (cards, youngest first pool
                              first; /api/tokens/featured). right: a drawer with the chosen
                              token's line and market data, shut until a token is picked and
                              closed by its ×; at 1200px and wider it takes room from the
                              centre, narrower it slides over it. Phones stack centre, then lists
GET /wallet?c=<list>          the wallet page on one list: trending, stocks, memes, rwas, majors, defi
GET /wallet?t=<mint>          the wallet page with that token's drawer open (Social's Trending assets link here)
GET /icon/<mint>              token thumbnail, image/webp, 64 px
GET /social                   timeline
GET /social/saved             the timeline with Saved on (Saved was a page before it was a filter)
GET /social/friends           friends, and search for people
GET /social/notifications     replies to your posts and re-posts of them: New, then Earlier, under
                              a switch for Social's alerts on this device
GET /social/u/<name>          profile: card left, posts right (stacked on phones)
GET /social/edit              edit profile: photo, bio, location, passkey, recovery phrase
GET /social/p/<id>            one post: the thread above it, the post whole, its reply box, its replies
GET /social/c                 Messenger: chats left, "pick a chat" right
GET /social/c/<handle>        Messenger with that conversation open
GET /social/ads               your ads, or the editor when you have none
GET /social/ads/new           the editor, for a new ad
GET /social/ads/<id>          the editor, for one of your paid ads
GET /social/b/<id>[?m=1]      an ad's banner; m=1 is the phone copy
GET /social/shop              the Shop: badges and statuses
GET /social/k/<name>?v=<rev>  someone's own badge, a 64px PNG
GET /social/a/<name>          profile photo, full
GET /social/t/<name>          profile photo, timeline copy
GET /social/i/<id>/<n>[?m=1]  post photo n; m=1 is the phone copy
GET /social/v/<id>            post voice memo, audio/webm or audio/mp4, Range requests answered
GET /terms.pdf, /privacy.pdf
GET /healthz
```

#### Search and wallet

```text
GET  /api/search?q&lang&offset   → SearchApiResponse   (src/types.ts)
GET  /api/images?q&lang          → Brave image results
POST /api/balances {owner, mint?} → BalancesApiResponse
POST /api/holdings {owner, range?} → HoldingsApiResponse  range: 1h, 24h (default), 1w, 1m
POST /api/history {owner, after?} → HistoryApiResponse   20 transactions a page, newest first
POST /api/entries {owner, basis?} → EntriesApiResponse   each holding's average entry: what was paid for it
POST /api/assets {mints}          → AssetsApiResponse    up to 50 unindexed mints: Helius getAssetBatch, cached 10 min
GET  /api/tokens/top              → {tokens: TopToken[]}   30 verified mints by 24h volume
GET  /api/tokens?c=&after=        → TokenPage              one list, 30 a page, by cursor; counts on page 1
GET  /api/tokens?q=               → {tokens: TopToken[]}   the whole index: mint, symbol, name
GET  /api/tokens/<mint>           → TokenDetail            indexed mints only; Jupiter, cached 30 s
GET  /api/tokens/<mint>/chart?r=  → PriceSeries            1h, 24h, 1w or 1m; indexed mints only
```

Every price chart (the search card, the wallet page's token and portfolio) is one line to
scrub, with 1H, 24H, 1W and 1M under it (client/js/chart.js, client/chart.css). 24H comes
with every quote: 24 hourly ticks and their range. The other ranges are fetched for a mint
when someone picks one (src/lib/tokens/history.ts): 60 one-minute, 168 one-hour or 180
four-hour candles, held 1, 10 and 30 minutes and shared by everyone. Every series is read
onto the clock (`onClock`), because Jupiter only returns candles in which something traded
and a quiet token's "last sixty minutes" would otherwise span days. The hourly tick refresh
and these fetches share one pace to the chart API, and a person's fetch goes ahead of the
refresh.

The wallet page reads the signed-in account's address, or a wallet connected in the trade
dialog when nobody is signed in. On a desktop it fills the viewport exactly: the left half
scrolls as one column, with the token list's name, list buttons and search pinned over its
rows, and the page itself never scrolls. The holdings list runs to its full length, with no
scroller of its own. `Holding`, `TopToken` and History's `ActivityMove` carry `icon: true`
when a thumbnail is served at `/icon/<mint>`. A History swap shows the token it traded,
taking SOL as the side every trade starts from: its logo with a green + when bought, a red −
when sold.

A token the index does not carry is unidentified. The portfolio counts them in its "Not
shown" note (`unpriced`, with the first 50 as `unknown`), and History names one by its
mint's ends; either opens a dialog (client/keys/main.js) with each one's amount, mint and
supply, named by what `POST /api/assets` finds. Its logo is loaded by the browser from the
creator's own URL, with no referrer, and never synced to `/icon/`.

Every indexed token is one **kind**, read off Jupiter's tags at the hourly rebuild
(`tokenKind`, `src/lib/tokens/jupiter.ts`), first match winning: Stablecoins (`stable`,
`yb`), Stocks (`stocks`, `xstocks`, `equities`, and pre-IPO shares), RWAs (`rwa`,
`commodities`), Majors (`major`, a verified wrapper of BTC, ETH or SOL, and $UTCC), DeFi (`lst`,
`yield`, `defi`, `infra`), Memes (`meme`), else Other. The wallet page lists **Trending** (the
busiest 5% of verified tokens traded today, stablecoins left out before the cut,
`TOKEN_TRENDING_SHARE`), then Stocks, Memes, RWAs, Majors and DeFi, each all of its kind,
busiest first. A pinned mint Jupiter has not verified ($UTCC) is on its kind's list too, but
never Trending or the top 30. Every list is built once per rebuild and served a page at a
time by a `volume_mint` cursor, which stays put across a rebuild where an offset would not.
Infinite scroll asks for the next page a screen ahead.

With three kinds or more, `/api/holdings` adds `slices`: the total by kind, each with its own
series over the range asked for, and the portfolio chart draws them all on one axis beside the
total, each as its change over the range. Past 24h, only the 16 largest holdings are asked for
their history; the rest are held flat and count against the half of the value that must have
a history for a line to be drawn. The rows under the chart are the legend and read the hovered
moment; picking one
brings its line forward, shows its worth in the figure, and narrows the holdings to it. With
one or two kinds there is no split: the chart is the total's line alone.

**Live prices.** Every figure on the page ticks: the total, each holding's worth and profit,
the breakdown, the newest point of each line, the list rows, the cards and the drawer. One
stream per page (`POST /api/prices/live`, server-sent events read with fetch, POST so the
held mints stay out of the request log) carries up to 60 mints on show, holdings first, and
is reopened when that set changes, shut while the tab is hidden. The server
(`src/lib/tokens/live.ts`) asks Jupiter Price v3 for the mints any page is watching, one
call of up to 50 every 5 s round-robin, so the cost is 12 calls a minute however many
watch, and none when nobody does; it asks at `detail` priority, so it gives way before
trades. Each answer goes into the index as well, so the next holdings read agrees. A moved
figure flashes green or red. Nothing redraws mid-scrub. The client half rides `rows.js`
(`client/rows/live.js`), since `wallet.js` had no first-flight room for it.

**History**, under the portfolio's total, takes the centre column's place with Back at the
top left (the phone's own back gesture works too) and lists what the wallet has done, newest
first under day headings: Sent, Received, Swapped, Failed, each opening on Solscan
(`src/lib/history.ts`, `client/wallet/history.js`). Pages come from Helius's
`getTransactionsForAddress` with `tokenAccounts: "balanceChanged"`, because a token paid into
an account the wallet already holds never names the wallet's own address; the cursor is
Helius's `paginationToken`, and nothing is stored. Each transaction is read as the wallet's net
change per token from the balances before and after, with the fee and the rent of any token
account it opened put back, so a token sent reads as that token alone. Amounts only, never
dollars, since nothing knows the price at the time. A transaction the wallet did not sign is
left out, and counted, when it moved under a cent or only tokens the index does not carry:
airdrop spam and address poisoning. The other end shows as `@name` when it is an account here.

Under each holding's worth is its profit, the price now against its **average entry**, in
dollars and percent (`POST /api/entries`, `src/lib/entries.ts`), the entry itself on hover.
A token entered at what was paid for it, however long ago: the other side of the swap, priced at
the hour it happened, unless the two sides are worth more than twice apart (not a trade but a
deposit or a mint), when each token takes its own price. A token bought with nothing to price it
by, as one too new for the chart API is, cost what was paid. Received, at the price it arrived
at. A sale or a send takes out the average, so what is left keeps its entry, and a position sold
down to nothing starts again at its next buy. The first time, the wallet's past is read newest
first from `getTransactionsForAddress` filtered to successes and to slots up to the one the
balances were read at, 100 at a time, only until every holding is traced back to the last time it
was empty; a holding not traced within 1,000 transactions is given no entry rather than one walked
from part of its past. Prices inside the day come off each token's hourly ticks; older ones off
Jupiter's chart API, hourly across the last 2,000 hours and daily before that, one call per token
(16 not already held per ask), held and shared by every wallet since a past price does not change.
A mint whose past cannot be priced is left without an entry.

What the walk leaves, the **basis** (each priced position's units and cost at that slot, the
holdings given up on, and the signatures counted in the last 150 slots), goes back with the answer.
The page keeps both in localStorage (`ug.entries`, one wallet at a time): while the balances are
the same it asks nothing; after they move it sends the basis back, and only the transactions since
are read, one call, those last 150 slots again in case the index had been behind. A basis whose
token units no longer add up with what came since, or that does not account for a holding, is
dropped for a full walk. An answer `settled: false` (a price not asked for yet, or a holding the
history does not add up for) is used for a minute before asking again. The page asks after the
holdings have painted, and each row holds the line's height empty until the answer lands, so
nothing moves. Nothing about the wallet is stored on the server.

The portfolio's chart and the chosen token's are one height (170px), so the halves line up.

A browser wallet swaps against Jupiter (`lite-api.jup.ag`) directly. A signed-in account's
swap is quoted, built, signed and sent by the server; see Keys below.

#### Social

Every write requires a matching `Origin`. Errors have the form `{error: string}`.

- `401`: not signed in, and the client forgets the session.
- `403`: wrong password while signed in; the session is kept.
- `429`: throttled; the response has a `Retry-After` header.
- `503`: the database is unavailable.

```typescript
type Me = { name: string; address: string; bio: string; loc: string;
            avatarRev: number; passkey: boolean; wait: number; unseen: number; unread: number };
type Note = { id: string; from: string; avatarRev: number; post: string; at: number;
             kind: "reply" | "repost"; seen: boolean };   // "comment" on notes from before replies
type Card = { id: string; by: string; text: string; at: number; views: number;
              replies: number; saved: boolean; reposted: boolean; repost: string | null;
              replyTo: string | null; root: string | null; context?: Card[];
              repostBy: string | null; originalRev: number; avatarRev: number; photos: number;
              audio: number; wave: string };   // audio: memo length in ms, 0 without one
              // context: on a timeline or a profile, what a reply is drawn under

POST /api/social/register      {username, password}          → {name, address}
POST /api/social/login         {username, password}          → {name} | {passkey: {challenge, id}}
POST /api/social/login/passkey {username?, id?, challenge, clientData, authenticatorData, signature} → {name}
POST /api/social/passkey/login {}                            → {challenge}
POST /api/social/recover       {phrase, password}            → {name}
POST /api/social/logout        {}                            → {ok, name}   ends every session of the account; name: the held account now active, or null
GET  /api/social/accounts                                    → {accounts: {name, avatarRev, active}[], max}
POST /api/social/switch        {name}                        → {name}   to an account this browser holds
POST /api/social/accounts/forget {name}                      → {ok}   stop holding it here; its sessions elsewhere stay
GET  /api/social/me                                          → {me: Me | null}

GET  /api/social/timeline?before&id&friends=1&saved=1&images=0&audio=0
                                    → {me, posts: Card[], next: {at, id} | null}
                                      friends and saved are ignored signed out
GET  /api/social/rail               → {people: {name, bio, avatarRev, posts}[], assets: RailAssets}
GET  /api/social/u/<name>           → {me, user: {name, address, bio, loc, avatarRev, posts: Card[]}}
POST /api/social/open    {post}     → {me, post: Card, above: Card[], replies: Card[]}
POST /api/social/post    {text} | application/octet-stream (text + up to 4 photos + a voice memo) → {post: Card}
POST /api/social/reply?post=<id> {text} | packed, as a post → {reply: Card}   (JSON may carry post instead)
POST /api/social/plus    {post}     → {saved}
POST /api/social/repost  {post}     → {ok}
GET  /api/social/notes              → {me, notes: Note[]}   every note kept, newest first
POST /api/social/notes/seen {}      → {ok}

GET    /api/social/users?q=<prefix> → {me, users}
GET    /api/social/people?q=<name>  → {people: {name, bio, loc, avatarRev}[]}   public; up to 3, exact name first
GET    /api/social/friends          → {me, friends}
POST   /api/social/friends {username} → {friends}
DELETE /api/social/friends/<name>   → {friends}

POST /api/social/profile {bio?, loc?}    → {ok}
POST /api/social/avatar  u32 tinyLen, u32 fullLen, tiny JPEG, full JPEG → {avatarRev}
POST /api/social/phrase  {password}      → {phrase}
POST /api/social/phrase/passkey/options {} → {challenge, id}
POST /api/social/phrase/passkey {challenge, clientData, authenticatorData, signature}
                                         → {phrase} | 409 {setup: true}
POST /api/social/swap {inputMint, outputMint, amount, slippageBps ≤ 300, quotedOut}
                      → {signature, outAmount} | 409 {requote: true}
POST /api/social/send {to, mint, amount, password? | challenge, clientData, authenticatorData, signature}
                      → {signature} | 403 {stepUp: true, passkey}
POST /api/social/send/passkey/options {} → {challenge, id}
POST /api/social/passkey/options {password} → {challenge, uid}
POST /api/social/passkey {id, challenge, clientData, attestation} → {ok}
```

A packed post is a u16 text length and the UTF-8, a u8 photo count, then each photo as u32
phone length, u32 desktop length and the two JPEGs. A voice memo is an optional tail: u32
byte length, u32 length in ms, 40 base64url characters of shape (one bar each, 0–63), then
the recording. The server keeps a memo only if its header says WebM or MP4; the length and
shape are the browser's and only drawn. A re-post carries the original's memo, as it
carries its photos.

**Voice memos.** The composer's wave button fetches `rec.js`, a dialog with one round
button. The browser records (WebM/Opus at 24 kbps where it can, MP4/AAC on an older
Safari) until it is stopped, reaches 3:00, or nears 640 KB, and an analyser samples
the level meanwhile to make the shape. A post draws the shape and its length without
fetching the file; the audio loads only when play is pressed. Only `/social` pages are
allowed the microphone (`Permissions-Policy`), and `media-src blob:` lets the composer
play a memo back before it is posted.

**Notifications.** A reply to your post, or a re-post of it, by anyone but you is a note.
A reply's note opens the reply, under what it answers.
The newest 100 are kept. The Notifications tab carries the count not yet seen (`Me.unseen`)
on every page, and its page lists every kept note, newest first: the ones not seen before
under **New**, the rest under **Earlier**. Each row shows the sender's timeline picture, what
they did, and the date and time in the reader's locale, and the whole row opens the post.
Opening the page marks every note seen, but a note stays listed under New until the next
visit.

#### Messenger

Messenger uses the same session, `Origin` check, error shapes and limiters as the rest of
Social. `Me` gains `unread: number`, so the Messenger tab shows a count on every page
without a request of its own.

Messages are end-to-end encrypted. The server stores public keys, ciphertext, and who
wrote to whom and when; it never holds a key that opens a message.

```typescript
type ChatKey = { v: number; pub: string; cred: string; iv: string; ct: string };
type Message = { id: string; from: string; at: number; kf: number; kt: number;
                 iv: string; ct: string; photos: number;
                 memo: string };   // a voice memo's sealed length and shape, "" without one
type Chat = { with: string; avatarRev: number; at: number; unread: number;
              pub: string | null; last: Message };

GET  /api/social/ck                         → {cred: string | null, key: ChatKey | null}
POST /api/social/ck/options {}              → {challenge, id}
POST /api/social/ck {pub, iv, ct, challenge, clientData, authenticatorData, signature} → {v}
GET  /api/social/c[?before=<at>&peer=<name> | ?after=<at>]
                                            → {me, chats: Chat[], next: {at, peer} | null}
GET  /api/social/c/<name>[?before=<at>&id= | ?after=<at>&id=]
                                            → {me, peer?: {name, avatarRev, keys: {v, pub}[]},
                                               messages: Message[], next: {at, id} | null}
POST /api/social/c/<name>  application/octet-stream → {message: Message} | 409 {stale: true}
GET  /api/social/cp/<id>/<n>                → sealed photo bytes, to the two people only
GET  /api/social/ca/<id>                    → sealed voice memo bytes, to the two people only
```

- **Keys.** Turning Messenger on makes an ECDH P-256 key in the browser. Its private half
  (PKCS#8) is sealed with AES-GCM under HKDF(PRF output of the account's passkey), and
  `pub`, `iv`, `ct` and the passkey's credential id (`cred`) are stored as the next version
  in `chat_keys`. Publishing needs a passkey assertion the server verifies, so a stolen
  session alone cannot swap in its own key. Old versions stay, so the other person can
  still open what was sealed to them.
- **Opening on a device.** The passkey's PRF output opens the box, and the key is kept in
  IndexedDB (`ug-chat`) as a non-extractable `CryptoKey`: one passkey prompt per device,
  none per visit. Logging out deletes the store.
- **Sealing.** A conversation key is HKDF(ECDH(mine, theirs)), with both names and key
  versions as `info`. Text is AES-GCM with `from>to` as additional data; each photo is its
  own IV and AES-GCM over the JPEG, with `from>to <message iv> <n>` as additional data. A
  voice memo is two boxes, each its own IV and AES-GCM: the recording, with
  `from>to <message iv> audio`, and its length and shape as JSON `{ms, wave}`, with
  `from>to <message iv> memo`, so the server holds neither what was said nor how long or
  loud. The POST body is a u16 header length, the header JSON `{kf, kt, iv, ct, memo?}`
  (`memo` the small box), a photo count, then each sealed photo as a u32 length and its
  bytes, then, with a memo, the sealed recording as a u32 length and its bytes. The box and
  the recording come together or not at all.
- **Stale keys.** `kf` and `kt` must be both people's newest versions. Otherwise the POST
  is `409 {stale: true}`, and the client fetches the keys again and reseals.
- A message is up to 500 characters and any number of lines, with up to four photos (the
  post composer's photo button and strip) and one voice memo (its microphone and
  recorder). Enter sends; Shift+Enter is a new line.
- **Voice memos** are drawn from their opened box, bars and length, as a post's are. The
  recording is fetched and opened only when play is pressed: the press plays an `<audio>`
  with no file yet, which starts once the opened file is given to it as a `blob:` URL, so
  the browser counts it as played from the tap. The list's preview of one says "Voice
  memo".
- Anyone signed in can message anyone who has turned Messenger on. Being friends is not
  required. Someone without a key is shown as not reachable yet.
- **The sidebar** is a filter input ("Message @handle") above the chats, newest first. The
  input narrows the loaded chats and suggests matching people to start a chat with. The
  list pages 30 at a time as it scrolls. A chat with unread messages shows **"N new
  messages"** in bold green instead of its preview.
- **The conversation** pages 30 messages at a time upward as it scrolls, keeping its
  place. The composer sits on the bottom edge of the page. On a phone the list and the
  conversation are separate screens.
- Delivery is polling, not a socket. While the page is visible, `?after=` on the chat list
  runs every 5 s. A moved conversation that is open pulls its new messages, which also
  marks them read.
- Every profile other than your own shows a **Message** button that opens
  `/social/c/<name>`.

#### Advertise

An ad is a call to action (the button's words and an https link), a title, a description,
an optional 3:1 banner, keywords, a bid, and where it runs: desktop and mobile, mobile only,
or desktop only. It runs in two places, from one budget:

- **Search:** one per results page, above the results, words only: Sponsored and the host,
  the title, the description, the call to action as a button.
- **Social:** one per timeline, after its second post, drawn as a post by the advertiser's
  account and marked Sponsored: the title as the caption, the banner, then a link icon,
  the call to action and the host. The whole post is the link. Every post someone writes
  that an ad's keyword matches becomes what their timeline's ad is picked from
  (`ad_topics`); a post nothing matches leaves it as it was. The first page of the
  timeline carries it, not Saved, and never the reader's own ad.

The editor shows the ad on the right as either one, on a computer or a phone, and under it
how it is doing: impressions on search and on social, spent, and left.

- **Money.** Each keyword is bought on its own, in whole dollars from $1. An impression
  costs the ad's bid, from 1¢. Of the ads with a keyword the query contains (every word of
  it, in any order), the one with the highest bid and the budget left for an impression is
  shown; equal bids take turns. A 2¢ ad is shown before a 1¢ one until its budget is spent.
- **Paying.** Checkout saves the ad as `pending` and returns an order: a Solana Pay transfer
  request to `TREASURY_WALLET` for the total, in SOL or in USDC, with a random `reference` key
  and the campaign's memo (`UG-` and eight characters, made with the ad and the same on
  every payment for it). The SOL amount is fixed at checkout from the token index's price;
  SOL is offered first, because a wallet asked for a token it does not hold refuses the
  request. A wallet may also send neither the reference nor the memo (Phantom's scanner
  sends a plain transfer of the amount), so each order's amount is its own too: up to
  9,999 base units on top of the price, under a cent, that no open order already asks for.
- **Seeing a payment.** While an order is open (24 hours), a loop on the server reads every
  transaction into `TREASURY_WALLET` and its USDC account, newest since the last read, every 5 s
  while an order is under 15 minutes old and every minute otherwise. Each SOL or USDC
  transfer in is matched to an open order: by the reference it carries, else by the memo
  (the order asking exactly that, or the oldest it covers), else by the exact amount of an
  order made before it. The order's keywords then gain their budget, once, the ad becomes
  `active`, and the receipt keeps the transfer: signature, SOL or USDC, the amount, the
  payer, and what matched it. One transfer pays one order. A transfer that names no order
  is logged. The editor's dialog only asks whether it has. Pending ads never paid are
  deleted after 48 hours.
- **Receipts.** Every checkout is kept, paid or not. Checking out again for the same budget
  within 15 minutes shows the same order and code rather than making another. The list
  page has two tabs, Campaigns and Receipts (`/social/ads/receipts`). Receipts has one row
  per campaign, by its memo: what has been paid for it and in how many payments, whether a
  checkout is waiting (whose code it can show again), and the latest transaction. Its
  details list every checkout the campaign has had, paid or not: order, reference, payee,
  what it asked, what arrived from whom, and how it was matched, since a campaign can be
  paid more than once and each payment is its own transaction. The list page shows once
  there is a campaign or a receipt.
- **Drafts.** The editor keeps what has not been saved in `localStorage` (`ug.ad.new`, or
  `ug.ad.<id>`): the words, keywords and what each adds, the bid, devices, a picked banner
  as data URLs, and a pending ad's id, so checking out again after a reload keeps its memo.
  A reload brings it back, with a way to discard it; saving or paying clears it.
- **Editing.** A paid ad is never withdrawn: there is no delete, and a keyword with budget
  left cannot be removed. Its words, link, banner, bid and devices can change at any time,
  and take effect at once. Budget added to its keywords, or a new keyword, is a new order.
- **Serving.** `src/social/ads.ts` holds every active ad with budget left in memory,
  re-read every minute and after every save or payment, so a page never waits on Postgres
  for one. The server picks the ad from the query, or the reader's topic, and the device
  (`Sec-CH-UA-Mobile`, else the user agent), as it renders the search shell or answers the
  timeline. Every ad it puts on a page is an impression, charged there; crawlers get none.
  Charges are written in batches every 5 s, and on shutdown. A search made in the page (not
  a page load) has no ad.

```typescript
type AdKeyword = { keyword: string; budget: number; spent: number; shown: number; social: number };
type Ad = { id: string; memo: string; status: "pending" | "active"; cta: string; title: string;
            body: string; url: string; devices: "all" | "mobile" | "desktop"; bid: number;
            banner: number; created: number; at: number; keywords: AdKeyword[] };
type Order = { id: string; ad: string; title: string; memo: string; reference: string; to: string;
               cents: number; usdc: number; lamports: number | null; at: number;
               status: "open" | "paid" | "expired";
               urls: { usdc: string; sol: string | null } | null;   // solana:… while open
               paidAt: number | null; signature: string | null; fund: "sol" | "usdc" | null;
               received: number | null; payer: string | null;
               matched: "reference" | "memo" | "amount" | null };
type SocialAd = { id: string; owner: string; ownerRev: number; title: string; cta: string;
                  url: string; host: string; img: string; imgM: string };

GET  /api/social/ads              → {me, ads: Ad[], receipts: number, payable}   paid ads, newest first
GET  /api/social/ads/receipts     → {me, receipts: Order[]}     every checkout, newest first
GET  /api/social/ads/<id>         → {me, ad: Ad, payable}
POST /api/social/ads              application/octet-stream → {ad, order}
POST /api/social/ads/<id>         application/octet-stream → {ad, order: Order | null}
GET  /api/social/ads/order/<id>   → {ad, paid, open}
```

The timeline's answer gains `ad: SocialAd | null`, on its first page.

A saved ad is a u16 length and the JSON `{cta, url, title, body, devices, bid, banner:
boolean, keywords: {keyword, add}[]}`, where `add` is the cents a keyword gains, then
optionally a new banner as a post photo is sent: u32 phone length, u32 desktop length, the
two JPEGs. `banner: true` without one keeps the current banner.

#### Shop

The Shop (a store, skeu-icons' `store`, `ic-shop`) sells what is worn after a name: one
badge and one status at a time. It is a sidebar item beside Advertise, wide screens only;
on a phone, Edit profile has a "Badge & status" row that opens it. Its page is its own
bundle (`shop.js`). The catalogue is `src/social/shop.ts`, bundled into the client too.

- **Packs.** Checkmarks ($5): `badge-check` in blue, green, red, orange, yellow, purple,
  pink, black and white (`bd-<colour>.svg`). Your own badge ($3): upload a picture, drawn
  whole onto a 64px square PNG in the browser, 20 KB at most. Fruit statuses ($5): ten
  fixed ones (`st-<fruit>.svg`), such as Chilling Vanilla, Good Mango and Top Banana. Where
  skeu-icons has no such fruit, `scripts/skeu-icons.mjs` repaints one it has (mango and
  peach are its apple; lime is its citrus).
- **Paying.** As for an ad: a Solana Pay order (`shop_orders`) to `TREASURY_WALLET`, with
  its own reference, memo and amount, which the same payment loop matches and credits. A
  paid order is the pack owned for good. The checkout dialog is `client/js/solpay.js`,
  shared with Advertise.
- **Gifts.** Every pack has Gift, which asks for a username and checks out the same way;
  the order (`shop_orders.for_name`) makes the pack theirs once paid. The buyer watches
  the checkout; a person who already owns the pack cannot be given it.
- **Admins.** `SHOP_ADMINS`, comma-separated usernames, may unlock any pack for
  themselves (Unlock beside Buy) or anyone (Unlock for them, in Gift), for nothing. An
  unlock is kept as an order paid at once at $0, matched `admin`, with the admin as its
  buyer, so ownership has one source and every unlock a record.
- **Wearing.** `users.badge` ('' or a colour, or `u` and the upload's revision) and
  `users.status`. Every row that carries a name carries `mark`, `"<badge> <status>"`
  (left out when neither), and the client draws it after the name: posts (and a
  re-post's original author, `originalMark`), the timeline ad, Friends, Notifications,
  Messenger and the rail. On a profile the badge follows the name, and the status lies
  as a pill along the foot of the picture.

```
GET  /api/social/shop                 → {packs, owned, badge, status, badgeRev, payable, admin}
POST /api/social/shop/buy {pack, for?}   → {order}         Solana Pay, as an ad's; for: a gift
POST /api/social/shop/grant {pack, for?} → {ok}            SHOP_ADMINS only
GET  /api/social/shop/order/<id>      → {paid, open}
POST /api/social/shop/wear {badge?, status?}  → {badge, status}   "" for none; "u" your own
POST /api/social/shop/badge  64×64 PNG → {badgeRev}
```

`GET /api/social/shop` also lists `prizes`, the Fruit Slots gifts held, and `items`, what is
owned one at a time: fruit statuses bought with credits or given (`st:<fruit>`), and the games'
badges won by a place on a board (`bd:<id>`, see Live games). The Shop shows a status owned
alone as wearable within the Fruit statuses pack, and each game's badge set as a pack no one can
buy: its badges won, and for the rest the place that unlocks them. It also has `shotgun`, the
Shotgun credits banked, and shows Shotgun's badges with their price and Unlock (a confirm
dialog) once the bank covers one.

### Data Model

The Postgres tables are defined once, in `SCHEMA` in `src/social/db.ts`, and nowhere else:

```text
users    name PK, uid, pass_salt, pass_hash, phrase_salt/iv/tag/ct, address UNIQUE, bio, loc,
         avatar_rev, last_post, created, passkey_id UNIQUE, passkey_cose, passkey_alg,
         passkey_count, epoch, key_iv/tag/ct
posts    id PK, by_name, text, at, views, photos, audio, wave, repost → posts.id  (UNIQUE repost, by_name),
         reply_to → posts.id, root → posts.id            (a reply; comments became these)
notes    id PK, to_name, from_name, post, at, seen, kind            (newest 100 per person)
saves    post, by_name, at                                          (PK post, by_name)
friends  owner, friend                                              (PK owner, friend)
chat_keys name, v, pub, cred, iv, ct, at                          (PK name, v)
messages id PK, pair, from_name, to_name, at, kf, kt, iv, ct, photos   (newest 1,000 per pair)
chats    owner, peer, at, last → messages.id, unread               (PK owner, peer)
ads      id PK, owner → users, memo UNIQUE, status, cta, title, body, url, devices, bid,
         banner, created, at
ad_keywords ad → ads, keyword, budget, spent, shown, social         (PK ad, keyword), cents
ad_orders id PK, ad → ads, reference UNIQUE, pay_to, cents, usdc, lamports, plan, at,
         paid_at, signature UNIQUE, fund, received, payer, matched     every checkout: its receipt
ad_topics name PK → users, text, at                                 a person's latest matched post
```

Pictures and voice memos are files, not rows:

```text
data/social/avatars/<name>.jpg     profile, ≤ 14 KB, width ≤ height, no crop
data/social/avatars/<name>.t.jpg   timeline copy, ≤ 2 KB, ≤ 80 px wide
data/social/posts/<id>-<n>.jpg     ≤ 48 KB, ≤ 1600 px edge
data/social/posts/<id>-<n>.m.jpg   phone copy, ≤ 14 KB, ≤ 640 px edge
data/social/posts/<id>.webm|.m4a   voice memo, ≤ 640 KB, ≤ 3 min
data/social/chat/<id>-<n>.bin      sealed message photo: IV + AES-GCM(JPEG ≤ 48 KB)
data/social/chat/<id>-a.bin        sealed message voice memo: IV + AES-GCM(recording ≤ 640 KB)
data/social/ads/<id>.jpg           ad banner, 3:1, ≤ 48 KB, ≤ 1200 px wide
data/social/ads/<id>.m.jpg         phone copy, 3:1, ≤ 14 KB, ≤ 640 px wide
data/cache/icons/<mint>.webp       token logo, 64 × 64, about 1 KB; a cache, rebuilt by the sync
```

Sign-up draws the new account's picture once (`src/social/avatar.ts`): a head and shoulders
over a dithered gradient in the account's own colours, as a 480 px and an 80 px square within
the limits above, written to its two avatar files, starting it at `avatarRev` 1. Nothing draws
it again; it is only served. The colours come from a hash of the username
(`src/social/backdrop.ts`, FNV-1a), with lightness kept between 42% and 85% and saturation at
half or more, so none is black, white or grey. An upload replaces the picture like any other
photo. Where the upload is transparent, the browser paints the owner's same gradient behind it
before compressing (`avatar.js`, bundled from that same file), so a cut-out keeps its colours.
Accounts from before keep the picture they started with, or `avatarRev` 0 and none.

**Token thumbnails.** After each hourly index rebuild, the server fetches the logos of every
indexed mint, busiest first, that are missing or more than a week old. It shrinks each one
with `sharp` to 64 × 64 WebP and writes it to `data/cache/icons`. An IPFS logo falls back to
Pinata's and then ipfs.io's gateway, and a logo that fails is retried on the next sync. The logo URL comes from token metadata that anyone can set, so it is
fetched only over `https`, from a named public host (no IP literals, `localhost`, `.local` or
`.internal`), with redirects followed by hand under the same rule, a 1 MB cap and an 8 s
timeout.

The limits live in `src/social/limits.ts`:

| What | Limit |
|---|---|
| Post, reply | 4,000 characters, line breaks kept; a card shows 256 before See more |
| Bio | 160 characters, one line |
| Location | 40 characters |
| Photos per post | 4 |
| Voice memo | 1 per post, 3 minutes, 640 KB |
| Replies per post | 100 |
| Friends | 200 |
| Time between posts | 10 minutes |
| Message | 500 characters, 4 photos, 1 voice memo |
| Messages kept per conversation | 1,000, oldest dropped with their photos |
| Ad | call to action 24, title 60, description 140, link 200 characters |
| Ad keywords | 20, each 40 characters, from $1 in whole dollars |
| Ad bid | 1¢ to 100¢ an impression |

**Profile picture shape.** The picture is drawn at its own aspect ratio, anywhere from
square to portrait. The browser scales it before upload, and nothing crops it. It is shown
at 200 px wide on a profile and 40 px wide in a feed, with `height: auto` and
`border-radius: 0`. Every other image may round its corners, but a person may not.

### Flow

**Joining and recovering.**

```mermaid
sequenceDiagram
    participant U as Browser
    participant S as Server
    U->>S: POST /register {username, password}
    S->>S: 12-word phrase → Solana address; phrase sealed under password
    S-->>U: session cookie (epoch 0)
    U->>S: POST /phrase {password}
    S-->>U: phrase, shown once behind the password
    Note over U: later, password forgotten
    U->>S: POST /recover {phrase, new password}
    S->>S: address from phrase → account; reseal; clear passkey; epoch + 1
    S-->>U: new session; every older cookie is refused
```

**Keys.** Each account's phrase is sealed twice: under the person's password (scrypt,
`phrase_*`) and under `WALLET_KEY` from the environment (AES-256-GCM, `key_*`). The second
copy is what lets the server sign, so trading needs no wallet app and no prompt.
`WALLET_KEY` is required in production and never stored in Postgres, so a copy of the
database opens no key. No response carries key material; `scrub` in `guard.ts` removes the
columns if a handler ever tries. Accounts made before `key_*` get it at their next password
entry; until then swap, send and passkey reveal answer `409 {setup: true}`.

**Swapping and sending.** The server signs only what it built or fetched itself:

1. Swap: the browser quotes for display, then posts the pair, amount, slippage and the
   output it showed (`quotedOut`). The server asks Jupiter for its own quote; one below
   `quotedOut` less the slippage is refused (`409 {requote: true}`), and the slippage it
   builds with is narrowed so Jupiter's on-chain minimum stays at or above that floor.
   Before signing, the transaction must have one signer, the account, as fee payer, and
   every instruction must be Jupiter's program or one of the few forms around it: compute
   budget (priority fee capped), funding and syncing the account's own wrapped SOL,
   opening the account's own token accounts, and closing them back to the account. A
   simulation then has to show at most `amount` leaving, at least the floor arriving in
   the account's own token account, and no more SOL spent than fees and rent. Only then
   is it signed and submitted through Helius.
2. Send: the server compiles the transfer itself. SOL is a system transfer. A token first
   opens the recipient's associated token account (idempotent, paid by the sender), then
   `TransferChecked`, so a brand-new wallet can receive anything. A session alone may send
   up to $25 a day, valued from the token index; beyond that, or for a token the index
   cannot price, the request needs the password or a passkey assertion and otherwise gets
   `403 {stepUp: true}`. The dialog always shows a review step with the full address.
3. A rent failure ("Every Solana account must keep about 0.001 SOL") is explained, not
   reported as a generic error.

**The wallet page's dialogs** live in `keys.js`: Recovery phrase (password or passkey),
Receive (address as a QR code, plus Copy), and Send (token, recipient with Paste, amount
with Max).

**Paying someone.** People pay each other in $UTCC (mint `HGTXnhgyast5fJKhMcE4VgyeEVWhYKEsHxpZtpjhrYqA`,
6 decimals, kept in `client/js/utcc.js`) and nothing else. A profile's **Pay** opens one
amount field in $UTCC with the payer's balance (pressing it sends all of it) and four
steps, **+10**, **+100**, **+1k** and **+10k**, each added to the amount; a step the balance
cannot cover is off. Short of $UTCC, the note links to the coin in the wallet to buy it.
**Send** reviews and then sends from the account's wallet (`POST /api/social/send` with the
$UTCC mint). **Scan QR code** shows a Solana Pay request with `spl-token` set to $UTCC, and
the amount when there is one. On your own profile the code asks to be paid, and Send asks
who to pay first.

**$UTCC balance.** On screens 901 px and wider, the signed-in account's $UTCC sits under
the section tabs, linking to `/wallet?t=<mint>`. Where the tabs are icons alone it is the
coin over an abbreviated figure. It is read again after a send and when the page comes
back into view. Phones neither show it nor ask for it.

**Messaging.**

1. With no passkey on the account, Messenger asks for the password and adds one in place,
   the same enrolment the profile runs. Then **Turn on Messenger**: one more passkey
   prompt (browsers want a fresh tap for it) makes the key, seals it, and proves it to the
   server.
2. On another device, or after the store was cleared, **Unlock messages** asks the passkey
   once and opens the stored box. A passkey that was replaced cannot open the old box, so
   the page offers **Start a new key**; messages sealed to the old key stay closed there.
3. Typing a handle into the filter and pressing Enter, a suggestion, or a profile's
   **Message** button opens a conversation. Sending appends the message once the server
   returns it; there is no optimistic copy to reconcile.

## Constraints

**Bytes**

- Every first-flight response is at most **14,250 B gzip**: one TCP initial window, less the
  headers. `index.html` gets 13,350 B, because the server injects the price strip and an ad
  into it.
  The build fails when any response is over budget, and prints only what is over.
- Stylesheets are inlined. The social document is pruned at build time to the selectors its
  bundle and markup can produce.
- Assets are precompressed at build time: brotli quality 11 and gzip -9.

**Dependencies**

- Server runtime dependencies: `express`, `compression`, `pg`, `sharp`. Adding a dependency
  needs a trade-off entry in this spec.
- Client runtime dependencies: none. No framework and no web fonts.
- Build: esbuild, lightningcss, html-minifier-terser.

**Browser-native first**

- Font: `system-ui, Helvetica, Arial, sans-serif`. Weights 400–700.
- Theme: `color-scheme: light dark` and `prefers-color-scheme`. Controls and scrollbars
  follow the system.
- Use native controls before building one:

  | Need | Native control |
  |---|---|
  | Modal | `<dialog>` |
  | Validation | `required`, `minlength`, `maxlength` |
  | Language picker | `<select>` |
  | Photo picker | `<input type="file">` |
  | Search field | `<input type="search">` |
  | Images | `loading="lazy"`, `decoding="async"` |

- Branding is limited to the wordmark, one green (`--go #39a11c`, `--buy #167c3c`),
  pill-shaped primary buttons, and the search field.

**One design language across the super app**

Search, the wallet page, Social and Messenger are one app, so the same action looks, reads
and behaves the same wherever it appears. Before adding a button, reuse the one that
already exists for that action.

- **One header.** Every page has search's header: wordmark, search field, account control.
  Its rules live once, in `header.css` and `acct.css`, which the build appends to every
  page's sheet; a page's sheet adds to them and never copies them. That is also what lets
  the wallet page have the header without inlining the rest of `app.css`.
- **One sheet for every dialog.** Every dialog is iOS's sheet (`client/js/ios-sheet.js`): a
  navigation bar with the title centred, a grey close button and, for a step, Back at its
  leading end. On a phone it rises from the bottom, inset 8px from the edges, follows the
  keyboard up, keeps clear of the home indicator, holds the page still, and a drag down on
  its bar dismisses it; wider, it is a centred card. Native dialogs get it from
  `sheet.js` (`dismissible`, `sheetDialog`), the money dialogs from `ui.js` (`dialog`). Its
  controls (`.ios-btn`, the grouped rows `.ios-gp`/`.ios-fr`) are for any dialog's content;
  fields are 16px or more so iOS never zooms on focus. Photo viewers stay full screen, and
  the offline screen is a page, not a dialog.
- **One component per action.** Log in is `.ac-in` in a header and `.ac-go` on a page, and
  both go to the one login page. A dialog shared by several pages is one module (see
  `login.js`, `ui.js`), not a copy per page.
- **One label per action.** The words live in one constant (`LOGIN` in `acct.js`) and are
  not respelled: "Log in", not "Sign in" or "Login".
- **One set of shapes.** Header controls are small outlined pills. The primary action on a
  page or in a dialog is a filled `--buy` pill. Secondary actions are text buttons.
- **No reserved space for what is not there.** An empty error or status line takes no
  room; it appears when it has something to say.
- **Same layout for the same state.** A side panel that stands alone (Messenger's chat
  list, a profile card, the signed-out Log in panel) is the left column.
- Targets: ES2020; Chrome 90, Firefox 90, Safari 14.1.

**Code**

- Plain functions and modules. No classes, decorators, or build-time magic in client code.
  No TypeScript syntax in `client/`.
- No comments that restate code. A comment is allowed only for a constraint the code cannot
  show: a protocol quirk, a budget, or a browser bug. It gets one line.
- Scripts log failures and one line of result. They do not print banners, progress, or
  explanations.
- One source per fact. The schema lives in `db.ts`, limits in `limits.ts`, and budgets in
  `build-client.mjs`.
- DOM through `el()`/`$()` from `client/js/dom.js`. Lazy code through `load()` from
  `client/js/lazy.js`. Wallets through `client/js/wallet.js`.

**Availability and security**

- Search never depends on Postgres. Only `/api/social` answers `503`.
- A query that could be a username (`@`optional, 3–16 of `a-z0-9_`) also asks `/api/social/people`
  alongside `/api/search`. Matches show as cards above the results; nothing waits on them.
- Passwords are hashed with scrypt at N=2^15, off the event loop. Hashes from an older cost
  are resealed at login.
- Sessions are HMAC cookies that carry the account's `epoch`. Recovery and logout bump
  the epoch, so logging out ends the session on every device. The signing key is
  `SOCIAL_SECRET` when set, otherwise derived from `WALLET_KEY`: stable across boots and
  disks, and never a constant in the source.
- Every `/api/social` route has a per-address rate limit. Anything that checks a password
  (login, phrase, adding a passkey, confirming a send) shares one limit of 3 a minute;
  registering and recovery each allow 3 a minute. Per account, 3 wrong passwords a minute
  or 10 in 15 minutes hold further guesses back.
- Every server call to `lite-api.jup.ag` (hourly index, detail panel, swaps) spends from
  one budget in `lib/jupiterGate.ts`, under Jupiter's keyless per-IP limit, with a reserve
  only trades may use. A 429 pauses all of them for its `Retry-After`. The detail panel
  asks Jupiter only when it is opened on data older than a minute, and falls back to the
  last answer.
- Token logos are fetched only from public addresses (the resolver the socket uses
  refuses private ones), only as PNG, JPEG, GIF, WebP or AVIF, and resized with a
  5-second limit. libuv's pool is 16 threads so hashing and resizing don't hold up files.

**User input**

Everything a person types, uploads or puts in a URL is untrusted. That covers posts,
replies, chat messages, bio, location, usernames, search queries, `?q=`, `?buy=` and
`?lang=`. It is also true of what comes back from Brave, Helius and Jupiter. None of it is
ever executed or parsed as markup in the browser.

- **Sanitize on the server, on the way in.** Every field goes through one validator in
  `src/social/limits.ts` before it is stored or used, and a field without one is refused.
  - Text passes through `shortText`/`postText`. These replace control characters, collapse
    whitespace, trim and enforce the length. The validators also remove bidirectional
    override characters (U+202A–U+202E, U+2066–U+2069), so a line cannot display reversed.
  - Names match `NAME`, and ids match their own format. `lang` must be on the allow-list the
    picker offers. A mint must decode as a 32-byte base58 key.
  - An upload must parse as a JPEG (`jpegSize`) within its byte and pixel limits, and is
    stored and served only as `image/jpeg`.
- **Store text as the person wrote it, and escape it on the way out.** The database never
  holds HTML-escaped text, so nothing is escaped twice and no escaping step can be
  forgotten on a second path.
- **Render as text, never as markup.** User and third-party values reach the DOM only
  through `textContent` (`el(tag, {text})`), `setAttribute`, or `img.src`. `innerHTML`,
  `insertAdjacentHTML`, `outerHTML`, `document.write`, `eval`, `new Function`, and
  string arguments to `setTimeout`/`setInterval` never receive them. The one allowed use of
  `innerHTML` is a string built entirely from values the same function computed, such as
  chart paths or a QR code. It carries a one-line comment saying so.
- **No link, style or handler taken from input.** Links point only at paths the client
  builds from a validated name or id (`/social/u/<name>`, `/social/p/<id>`). A URL from a
  person is shown as text and never becomes an `href`, with one exception: an ad's link,
  which must be `https:` to a named host with no credentials or port (`adUrl`), and is
  rendered escaped by the server with `rel="noopener sponsored"`. The editor's preview
  draws the ad without a link. A URL from a search result
  becomes an `href` only when its scheme is `http:` or `https:`. No input becomes a `style`,
  a class name, or an `on*` attribute.
- **The browser enforces the same rules.** Every document is served with the CSP in
  `src/server.ts`: `script-src 'self'` with no inline script, `object-src 'none'`,
  `base-uri 'none'` and `frame-ancestors 'none'`. Every response also carries
  `X-Content-Type-Options: nosniff`. The API answers only `application/json`, people's
  pictures only `image/jpeg`, and token thumbnails only `image/webp`, re-encoded by the server. An injection that slips past the rules above still cannot run.
- **Tests keep it true.** `social.test.ts` posts payloads such as `<img src=x onerror=…>`,
  `javascript:` URLs and control or bidirectional characters through every write route. It
  asserts that each is stored as plain text or refused.

## Trade-offs

- **Decision:** Static documents with one inlined stylesheet each, no SPA router
  - *Why:* Each page paints from its first flight and is cacheable as a file. A route change
    is a full page load of about 8 KB.
  - *Alternatives rejected:* An SPA shell, which has a larger first load and needs
    scroll-restoration code. SSR per request, which varies the HTML and blocks
    precompression.

- **Decision:** Profile pictures at their own aspect ratio, never cropped or rounded
  - *Why:* It is the product's one deliberate visual signature, and it costs nothing: the
    rule is `height: auto`.
  - *Alternatives rejected:* Circles, which are the platform default and exactly what this
    rejects. Cut-out shapes as transparent PNG or WebP, which do not fit the 14 KB profile
    ceiling. A per-person outline stored as a CSS `clip-path` polygon would cost only a few
    bytes (see Open Questions).

- **Decision:** Native controls and system fonts over a design system
  - *Why:* Zero bytes, familiar to every user on their own OS, and accessible by default.
  - *Alternatives rejected:* A component library, which costs more than the entire page
    budget.

- **Decision:** Messages end-to-end encrypted, keys sealed under the passkey's PRF
  - *Why:* Conversations are private in a way posts are not, and a database copy or a
    curious operator should read nothing. The passkey already exists for sign-in, so it
    is the key-holder with no new secret to manage, and asking it once per device keeps
    Messenger as effortless as the rest of the app.
  - *Alternatives rejected:* Server-held keys like the wallet's, which would not be end to
    end. A password-derived key, which the server sees at every login. Per-message
    ephemeral keys (forward secrecy), which need prekeys and a ratchet before the first
    message.
  - *Cost:* Messenger needs a passkey whose authenticator supports PRF. Losing every copy
    of the passkey, or recovering the account with the phrase, loses this side of the
    history.

- **Decision:** Chat as `messages` and `chats` tables next to `posts`, delivered by polling
  - *Why:* It reuses the session, limits, guard and database that Social already has, and
    adds one table, three routes and no dependency. Polling a visible conversation every
    5 s costs one small request and survives every proxy, VPN and in-app browser.
  - *Alternatives rejected:* WebSockets or server-sent events, which need connection state
    on the server and break behind some proxies. A self-custodial public log (the earlier
    Corpus draft), which keeps messages off our server but needs keys on the device, an
    indexer and a protocol of its own before the first message can be sent.

- **Decision:** Photos as files on disk, rows in Postgres
  - *Why:* Timeline queries stay small, and files serve with a one-day cache.
  - *Alternatives rejected:* Bytes in rows, which bloat every card query. Object storage,
    which adds a dependency before there is a need (see Open Questions).

- **Decision:** `sharp` to make token thumbnails on the server
  - *Why:* Logos arrive as PNG, JPEG, WebP, GIF and SVG from any host, at any size. Serving
    our own 1 KB WebP copy keeps the wallet page's thirty images small, keeps third-party
    hosts out of `img-src`, and means a visitor's browser never contacts them.
  - *Alternatives rejected:* Hot-linking the logos, which costs the full original bytes
    and tells the logo host who is looking. An image proxy such as wsrv.nl, which is a
    free service with no guarantee. Decoding the formats by hand, which is the opposite of
    maintainable.

- **Decision:** The server holds a sealed copy of every key and signs for the account
  - *Why:* A superapp has to trade and send in one tap, with no wallet app and no seed
    phrase to manage. Keeping `WALLET_KEY` out of the database means a database leak
    alone exposes nothing, and signing only server-built transactions means a stolen
    session can't send funds to an arbitrary address through a swap.
  - *Alternatives rejected:* Browser wallets only, which is the friction this replaces.
    WebAuthn PRF (the passkey derives the key), which needs a password step on first use
    and fails on browsers without PRF. Signing any transaction the browser hands over,
    which turns a session into a blank cheque.

- **Decision:** Prune the social stylesheet at build time instead of splitting app.css
  - *Why:* Social reuses the results layout. Keeping one source avoids drift, and pruning
    saves about 2 KB gzip per load.
  - *Alternatives rejected:* A shared `shell.css`, which would need a manual split of a
    2,000-line sheet in cascade order.

- **Decision:** Ads chosen and charged in memory, as the shell or the timeline is answered
  - *Why:* Search must not depend on Postgres, and an ad in the document paints with it,
    shifts nothing, and needs no second request or client code. The server is one process,
    so memory is the one place every charge is counted.
  - *Alternatives rejected:* An ad fetched by app.js, which costs a request, bytes in the
    bundle and a layout shift. A database read per results page. Counting in the browser,
    which anyone can fake.
  - *Cost:* Charges in the last 5 s before a crash are lost, in the advertiser's favour. The
    device is read from headers, so a narrow desktop window gets a desktop ad. Every page
    load is an impression, so reloading one spends its ad's budget.

- **Decision:** Solana Pay in SOL or USDC, matched by reference, memo, or an amount of its own
  - *Why:* Any wallet pays it from a QR code, and nothing is signed for the advertiser. The
    memo names the campaign, so its payments can be found by its code. Wallets differ in
    what they keep of the request, and the amount is the one thing every one sends, so an
    order's amount names it too, and the server reads what arrives at the payee rather
    than looking up a reference a wallet may have dropped.
  - *Alternatives rejected:* A Solana Pay transaction request, where the server builds the
    transaction: it controls every instruction, but the wallet has to reach the server over
    https, which a phone cannot do to a development machine.
  - *Alternatives rejected also:* Paying from the account's own wallet, which would put an
    advertiser's money through a session.

## Open Questions

- [ ] **Ad review.** Anything that passes the validators runs at once. Do ads need review,
      or a way for someone to report one?
- [ ] **Privacy policy.** Timeline ads are picked from what a person posts, and the latest
      matched post is kept for it (`ad_topics`). The canonical policy PDF should say so.
- [ ] **Reloads.** Every page load is an impression. Should one address be charged for one
      ad at most once in a while, so nobody can spend a rival's budget by reloading?

- [ ] **Key verification.** The server hands out public keys, so it could hand out its own.
      Should a conversation show a safety number both people can compare?
- [ ] **Unwanted messages.** Anyone can message anyone. Is the rate limit enough, or does a
      person need a way to mute a sender, or to see messages from non-friends separately?
- [ ] **How long messages are kept.** The spec keeps the newest 1,000 per conversation. Should
      messages also expire by age, so the server holds as little as possible?
- [ ] **Shapes beyond the photo's own outline.** Today a picture's shape is its aspect ratio.
      Should a person also be able to draw an outline, stored as a short `clip-path` polygon on
      their `users` row and applied on the profile and in feeds?
- [ ] **How tall a profile picture may be.** Nothing bounds it today. Is a 1:2 ratio the
      ceiling?
- [ ] **Existing code versus the code rules.** The current source carries long "why" comments,
      JSDoc types in `client/`, and a multi-paragraph build report. Is it stripped when a
      file is next touched, or in one pass? Are JSDoc type annotations allowed where `tsc`
      checks the client?
- [x] **Photos on Railway's disk** are lost on redeploy unless a volume is attached. Should
      that be a volume, or object storage? A volume: `data-volume` at `/app/data` holds
      both `data/social` and `data/cache`, since a service may mount only one. It pins the
      service to one replica; more than that means object storage.
- [ ] **Volume or organic volume.** The most-traded list sorts by raw 24h volume from
      Jupiter. Wash trading inflates it for some tokens. Should it sort by
      `buyOrganicVolume + sellOrganicVolume` instead?
- [ ] **Jupiter's keyless budget.** Server-side calls share one budget of 50 a minute, with a
      reserve for trades. If trading grows past that, is it time for an `api.jup.ag` key?
- [ ] **A leftover `data/social/db.json`** from an earlier store holds old hashes and sealed
      phrases. Should it be deleted?

## Out of Scope

- Group chats, voice, and video.
- Notifications by email. Web Push alerts are in scope: each device turns them on app by app
  (Social: replies, re-posts and messages; Wallet: a token sent from another account; Cow
  Trader and Packages: what they did), and the device shows one at once saying they are on.
- Moderation tooling beyond the rate limits and the per-account lock.
- Custom themes, dark-mode toggles, and user-chosen accent colours. The system decides.
- Native apps. The web app is the app, including inside wallet in-app browsers.
- Search index or crawler of our own. Results come from Brave.

## References

- [brand.md](../brand.md): budget model and palette
- RFC 6928: the initial congestion window of 10 segments
