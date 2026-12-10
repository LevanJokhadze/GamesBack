# GamesBack — Joker game server

Backend for **Joker** (ჯოკერი), the Georgian four-player trick-taking card game.
The server is authoritative; clients only send intents. All room logic lives in
`src/room-core.ts` and runs on two hosts with the same API:

- **Cloudflare Workers** (`src/index.ts`, `src/room.ts`): one Durable Object per game room.
- **Node** (`src/node-server.ts`, `npm start`): for Railway or any Node host. Rooms are kept in
  memory, so a restart or redeploy ends games in progress.

Frontend: [LevanJokhadze/Games](https://github.com/LevanJokhadze/Games).

## Features

- Full rules engine (`src/engine`): deck, dealing, trump, bidding with the dealer restriction,
  joker play (high/low, leading with a named suit), trick resolution, scoring, khishti and premium.
- Online rooms with 5-letter codes, reconnect by player id, host controls.
- **Spectators**: anyone who opens a full, started table watches it without seeing any cards,
  shows up in the people list and can chat.
- Bots fill empty seats.
- **Players who stop responding**: 30 s to play, then a warning and one more minute. Still
  nothing: −5 rating and a bot plays the seat. Not back within 2 minutes (a move or `back`):
  removed from the match, −25 more (30 in all), and a bot finishes the game. Every step is
  posted in the chat as a notice, and penalties are stored in `rating_penalties`.
  `TURN_MS` scales all three timers (warning = 2×, removal = 4×) for testing.
- **Chat and voice**: text chat for players and spectators; push-to-talk voice over WebRTC
  between people who joined voice, with the room WebSocket as the signalling relay.
- Rooms delete themselves after 12 hours without activity.
- WebSocket Hibernation API, so idle rooms cost nothing.
- **Accounts** (Node server): nickname (unique), first name, last name and photo are all required.
  A password (6+ characters, scrypt) lets the player log in on any device; each login is its own
  session token. The server stores only SHA-256 hashes of tokens. Failed logins are limited to
  10 per IP per 10 minutes.
- **Chess Elo**: every finished game with at least one account is rated (see below). Global
  leaderboard, per-player match history and a full summary of every match.
- **Score sheet for games played in person** (`src/offline.ts`, `src/engine/sheet.ts`): see below.
- **Play in pairs**: partners sit opposite (seats 1 & 3 against 2 & 4), team points are added up
  and the team with more points wins.

## Rules implemented

| Topic | Rule |
| --- | --- |
| Deck | 36 cards: 6–A in ♥ ♦, 7–A in ♠ ♣, plus two jokers (they replace the black sixes). |
| Game | 4 pulkas. **Standard**: 1→8 cards, 4 × 9, 8→1, 4 × 9 (24 deals). **Nines**: 4 pulkas of 4 × 9 (16 deals). |
| Trump | Deals under 9 cards: the next deck card is turned up; a joker means no trump. 9-card deals: the player left of the dealer sees 3 cards and names trump or no trump. |
| Bidding | From the dealer's left; the dealer bids last and cannot make the bids add up to the hand size. |
| Play | Follow suit; if void, play a trump if you have one; otherwise anything. A joker may always be played. |
| Joker | Played **high** it wins the trick (a later high joker beats an earlier one). Played **low** it loses. Leading a joker you name a suit: *high* = everyone must give their **highest** card of that suit (or a trump if void) and the joker wins; *low* = everyone must play that suit (or trump) and the joker is the lowest card. |
| Scoring | Exact bid: 50 × bid + 50 (bid 0 made = 50). All tricks of a deal with 2+ cards: 100 × cards. Missed: 10 per trick taken. Bid ≥ 1 and took 0: **khishti** (host chooses −200, −500 or −900). |
| Premium | Hit every bid in a pulka and your best deal of that pulka is added again. |

| Pairs | Optional. Seats 0 & 2 against 1 & 3. Everyone still bids and scores for themselves; the team total decides the winner and both partners share the place. |

House rules vary a lot between families and apps; these are easy to change in `src/engine/game.ts`.

## Bura (5 cards, in pairs)

Rooms can play **Bura** instead of Joker (`config.game = "bura"`, or create the room with
`POST /api/rooms {"game":"bura"}`). Bura is always 2 against 2: seats 0 & 2 against 1 & 3.
Engine: `src/bura/engine.ts`, bot: `src/bura/bot.ts`.

| Topic | Rule |
| --- | --- |
| Deck | 36 cards, 6–A. Order A > 10 > K > Q > J > 9 > 8 > 7 > 6. Points A 11, 10 10, K 4, Q 3, J 2 (120 in all). |
| Deal | First round: a random card picks the dealing team (red = seats 0 & 2, black = 1 & 3). Later: a player of the team that won the last round deals (partners take turns); after a tie the deal moves left. 5 cards each; the next card is trump and lies under the stock, drawn last. |
| Lead | The player after the dealer leads first, then the trick winner. Lead 1–5 cards of one suit. |
| Answer | Everyone plays the same number of cards. A set takes the trick over only if it beats the **current winning set** one-for-one (higher card of the same suit, or a trump against a non-trump); the highest beater wins. Every card on the table is shown face up to all players; the ones that don't beat are greyed out. |
| Refill | From the trick winner clockwise, one card at a time, up to 5 while the stock lasts. |
| Malyutka | All 5 cards of one non-trump suit may be played when answering any lead. It becomes the winning set; everyone who already played adds cards up to 5. |
| Bura | 5 trumps, shown on your turn: your team wins the round at its value. |
| Raises | Before leading: davi ×2, se ×3, chari ×4, panji ×5, shashi ×6. The partner must approve; then the other team answers (accept, raise again, give up). The answering team decides together: one partner suggests accept / raise again / give up, the other partner picks too. Same pick = done; a different pick goes back to the first partner, who can take it; if they still disagree, it counts as accepted. Teams alternate. Giving up scores the value before the raise. No raises in the round after a team first reaches 10. |
| Round | Counted by the server after the last trick: 61+ wins the round's value, 60–60 is a tie. No penalties. |
| Match | First team to 11. Rated as one team game (same Elo as Joker pairs), stored with mode `bura`; the match summary holds every round. |

WebSocket move: `bura {action}` where `action` is one of `lead {cards}`, `answer {cards}`,
`topUp {cards}`, `bura`, `raise`, `approve {yes}`, `respond {answer: "accept"|"raise"|"fold"}`.
The view (`game.kind = "bura"`) hides other hands only; `trumpCard` is always sent (`trumpInStock` says if it still lies under the stock).

## Poker (no-limit Texas Hold'em cash table)

Chosen with the project owner: a cash table with play chips, never rated.

- 2 to 9 seats (host picks, default 6). Blinds 5/10, 10/20 (default), 25/50 or 50/100.
- Everyone sits down with 100 big blinds. Out of chips: a free rebuy, dealt in from the next hand. Bots rebuy by themselves.
- People can sit down at any time: a newcomer who opens the room link during a game takes a free seat, or a bot's seat (the bot stands up and its hand is folded), and is dealt in from the next hand. `stand` leaves the table (the hand is folded); they are not sat down again when they reconnect.
- Standard no-limit betting: minimum bet one big blind, a raise is at least the last full raise, an all-in for less does not reopen the betting for players who already acted. Heads-up the button posts the small blind and acts first before the flop.
- Side pots, uncalled bets returned, odd chips to the first winner left of the button. Hands are shown only at a showdown.
- Not responding: the usual warning minute, then a bot checks or folds for the player; after two more minutes they lose the seat. No rating points are taken.
- The host ends the session (`end`); the final view lists every player's net chips, including people who left (`ledger`). Nothing is written to match history.
- Messages: `{ t: "poker", action: { t: "fold" | "check" | "call" } | { t: "raise", to } | { t: "rebuy" } }`, `{ t: "stand" }`, `{ t: "end" }`, plus `seat` / `addBot` / `removeSeat`, which also work during a poker game.

## Backgammon (2 players, match play)

`POST /api/rooms { game: "backgammon" }`, or switch a lobby with `config { game: "backgammon", matchTo }`.

- Standard rules: 15 checkers each, opening roll (one die each, higher moves first with both), doubles played four times, use as many dice as possible (the higher die if only one fits), hit blots go to the bar and must enter first, bearing off once all 15 are home (a higher die bears off from the highest point).
- Doubling cube (no beavers, no Jacoby since this is match play). Single game = cube, gammon = 2 x cube, backgammon = 3 x cube. Crawford rule: no doubling in the game right after a player first reaches match length - 1.
- Match length: 1, 3, 5, 7 or 11 points (default 5).
- Rated like the other games (FIDE Elo, one game between two players; the bot counts as 1500). Not responding: same as Joker (warning, -5 and a bot plays, kicked after 2 more minutes).
- An empty seat is filled by a bot at the start. Players move one checker at a time and can undo until they press done.
- Messages: `{ t: "bg", action: { t: "roll" | "double" | "take" | "drop" | "undo" | "done" } | { t: "move", from: index | "bar", die } }`. Board indexes are from seat 0's side: index 0 is seat 0's 1-point; seat 0 moves down, seat 1 up.

## Mafia (6-12 players, voice)

Code in `src/mafia/`. The server runs every phase on a clock and tells clients who may talk.

- Roles: the Don + 1 mafia (6-8 players), + 2 mafia (9-11), + 3 mafia (12); one detective, one doctor, the rest civilians.
- Night 1: cards only (the mafia see each other). Day 1: one minute each, in seat order. Every later day the next player opens the table.
- Night: mafia pick a victim (partners see each other's pick live; the Don's pick wins; nobody picks = no kill), then the detective (sees "mafia" / "not mafia"; the Don counts as mafia), the doctor (never the same player twice, self included) and the Don (looks for the detective). A dead or bot role's turn still takes a few random seconds so nobody can tell.
- Day 2+: dawn news, the victim's 30 s last words, from day 3 a minute of open talk, then one minute each; after their speech each player may name one candidate (or none).
- One candidate: everyone is asked once more (15 s); if nobody adds one, the candidate is out. Several: one minute of defence each in the order named, then a 20 s vote (no vote = abstain). A tie: 30 s more each and a second vote; a second tie means nobody leaves. The player voted out gets 30 s of last words.
- Talking: only the speaker (or everyone in the open talk) is relayed. Talking out of turn = a foul and 15 s of open mic; the 4th foul removes the player at once (no last words). No fouls at night. Dead players only watch. Text chat is closed during the game.
- The town wins when every mafia member is out; the mafia win when they are as many as the rest. Roles are shown to everyone at the end. Not rated.
- Bots fill empty seats (they skip speeches, name and vote at random, and act at night).
- Messages: `{ t: "mafia", action: { t: "finish" } | { t: "nominate", seat | null } | { t: "vote", seat } | { t: "pick", seat } | { t: "lock" } | { t: "check", seat } | { t: "heal", seat } | { t: "foul" } }`; lobby `config.seats` = 6-12.
- Voice: audio through the server (`pcm`) and talk lights are dropped for anyone who may not talk. Direct WebRTC audio is muted by the client.

## Chip Joker (4 players, play chips, unrated)

Joker played for play chips (`game: "chips"`, engine in `src/chips/`, message `{t:"chips", action}`). Follows the person's rules text of 2026-12-10.

- 40 cards: A down to 6 in all four suits plus 4 jokers; 10 cards each, so the player left of the dealer names trump from their first 3 cards (or no trump). Card play is classic Joker (must follow suit, else trump; the highest card of the led suit wins without trump or joker; all four jokers are equal, a later high joker beats an earlier one).
- The table agrees the stake (10 / 20 / 50 / 100), starting chips (500 / 1,000 / 2,000 / 5,000 / 10,000) and the khishti penalty (20 / 30 / 50%) in the lobby; everyone sees them before the host starts.
- Bidding as in Joker (the bids may never add up to 10). A bid costs `bid x stake`, paid into the deal's pot: bids 3,2,5,4 at stake 10 make a 140 pot. You can't bid more than you can pay for.
- Make your bid exactly and you take `bid/10` of the pot (bid 5 = 50% = 70). The rest of the pot freezes in the bank.
- Khishti (bid 1+ and took nothing) also pays 20/30/50% of the pot from their own chips into the bank.
- Always 4 pulkas of 4 deals. Then the two richest play a 20-card final (ties for a place: the earlier seat goes through). Whoever takes more tricks wins the whole bank and is the champion. 10-10: each finalist adds a blind of one stake to the bank and the final is dealt again.
- All-in: before your first card of the final you may declare an exact number of tricks (0-20) with all your chips. The opponent must call, naming their own exact number (not 20 minus yours), or fold: they give up the game, all their chips go to the declarer, and the declarer takes the bank and is champion. On a call both put in the smaller stack. Whoever is exact takes that pot; if both miss, the final is dealt again with the wager still in the pot. One all-in per final.
- A final that ties 8 times in a row is settled by splitting the bank and any wager.
- Not rated; a player who stops answering gets the usual warning, then a bot plays for them (no Elo penalty).

## Rating (Elo)

Exactly the chess (FIDE) formula: expected score `E = 1 / (1 + 10^((Rb − Ra)/400))`, change
`K × (result − E)`, K = 40 for the first 30 games, 10 once a player has reached 2400, otherwise 20.
Everyone starts at 1500.

- **Solo**: each pair of players at the table is one chess game; the higher final score wins
  (equal = draw). K is shared over the three opponents (K/3 each).
- **Pairs**: one team game. Each team is rated at its two players' average; each player gets
  their own `K × (result − E)`, so partners win or lose together.
- Bots count as 1500 and are never rated.

Code: `src/engine/elo.ts`, applied in `src/store.ts` inside one transaction per game.

## Score sheet (games played in person)

For games played with real cards. One player (the scorekeeper) creates a sheet with **four
registered accounts** (not typed names; they must be four different accounts and the scorekeeper
must be one of them), the seating order, who deals first, game type, khishti and pairs. Each deal
they write everyone's bid and tricks taken. The server checks every deal with the online rules
(bids 0..cards, the dealer can't make the bids add up to the number of cards, tricks add up to the
number of cards) and scores it with the same code as online games (`scoreDeal`, `closePulka`), so
points, premium and pairs totals are identical; a test replays bot games through the sheet to
prove it.

Against rating abuse: a sheet changes ratings **only when all four players have confirmed it from
their own accounts**. The scorekeeper's "finish" counts as their confirmation. Any player can send
it back for a correction instead; any edit clears all confirmations, so nobody confirms numbers
they haven't seen. Only the four players can open a sheet, only the scorekeeper writes it, and one
person can keep at most 3 unfinished sheets. A confirmed game is stored like an online one
(`games.source = 'offline'`) and counts for Elo (same formula, no bots), games/wins, the
leaderboard and match history.

Sheets are stored in `offline_sheets` (one JSON row per sheet with a version number; every write
must name the version it read, so two phones can't overwrite each other).

## Development

```bash
npm install
npm run dev        # wrangler dev on http://localhost:8787
npm run dev:node   # the Node server on http://localhost:8787
npm test           # engine, Elo and store tests (vitest)
# Postgres tests too: TEST_DATABASE_URL=postgres://... npm test (use an empty database)
npm run typecheck
npm run simulate   # play 200 bot-only games and print bot accuracy
```

## API

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/health` | Health check |
| POST | `/api/rooms` | Create a room (`{"game":"bura"}` for Bura, default Joker) → `{ "code": "ABCDE" }` |
| GET | `/api/rooms/:code` | Room info (404 if it doesn't exist) |
| GET (WebSocket) | `/api/rooms/:code/ws` | Join a room |
| POST | `/api/register` | `{nickname, firstName, lastName, avatar, password}` (avatar = JPEG/PNG/WebP data URL ≤ 300 KB) → `{token, user}` |
| POST | `/api/login` | `{nickname, password}` (nickname in any case) → `{token, user}` for this device |
| POST | `/api/logout` | Ends this device's session |
| GET / PUT | `/api/me` | Your profile / change it, including `password` (`Authorization: Bearer <token>`) |
| GET | `/api/leaderboard?limit=100` | Rated players by rating |
| GET | `/api/users/:id` | Profile and the last 20 games |
| GET | `/api/users/:id/games?limit=20&before=<ISO time>` | Match history, newest first, paged |
| GET | `/api/users/:id/avatar` | Profile photo |
| GET | `/api/games/:id` | Match summary: players, places, rating changes, every deal |
| GET | `/api/users/search?q=` | Find registered players by nickname or name (needs a token) |
| GET / POST | `/api/sheets` | Your open score sheets / create one `{players: [4 user ids], firstDealer, config}` |
| GET / DELETE | `/api/sheets/:id` | A sheet with its scores (players only) / delete it (scorekeeper, not once rated) |
| PUT | `/api/sheets/:id/deals` | `{version, deals: [{bids: [4], took: [4] or null}]}` (scorekeeper) |
| POST | `/api/sheets/:id/submit`, `/confirm`, `/reject` | `{version}`: finish, confirm, send back for a correction |
| GET | `/api/ice` | `{iceServers}`: voice relay (TURN) servers for the browser, empty when none is set |

WebSocket messages from the client (JSON): `hello {token}` (send first; without accounts
`hello {playerId, name}`), `start`, `config {config: {game, mode, khishti, pairs}}`, `seat {seat}`, `addBot {seat}`, `removeSeat {seat}`,
`trump {suit|null}`, `bid {bid}`, `play {cardId, joker?: {type: "high"|"low", suit?}}`,
`chat {text}`, `rematch`, `back` (end a bot takeover), `ping`.
Voice: `voice {on}` (joined/left voice), `talk {on}` (push-to-talk, broadcast as `talk {peer, on}`),
`rtc {to: peer, data}` (WebRTC signalling, delivered as `rtc {from: peer, data}`).
The server answers with `state {room}` (a per-player view, own cards only) or `error {message}`.

## Deploy to Railway (Node)

The service runs `npm start` (Railpack detects it). Settings:

- Variables: `ALLOWED_ORIGINS` = your frontend origin(s), comma-separated (or `*`). Railway sets `PORT`.
- Add a Postgres service and set `DATABASE_URL=${{Postgres.DATABASE_URL}}` on this service.
  Tables are created on start. Without `DATABASE_URL` accounts live in memory (lost on restart).
- Healthcheck path: `/api/health`.
- Generate a domain (Settings → Networking) or attach your subdomain, and use that URL as the
  frontend's `VITE_API_URL`.
- Keep one replica: rooms are in memory, so several replicas would not share games.
- Voice relay (optional, for players on mobile data or strict Wi-Fi): set `CF_TURN_KEY_ID` and
  `CF_TURN_API_TOKEN` from a Cloudflare Realtime TURN key (short-lived credentials are fetched and
  cached), or `TURN_URLS` (comma-separated), `TURN_USERNAME` and `TURN_CREDENTIAL` for any other
  TURN server. Without them voice connects directly, which some networks block.

## Deploy to Cloudflare

1. `npm install` and `npx wrangler login` (or set `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`).
2. In `wrangler.jsonc` set `ALLOWED_ORIGINS` to your frontend origin(s), e.g.
   `"https://joker.example.com"` (comma-separated for several; `*` allows all).
3. Optional custom subdomain for the API: uncomment `routes` in `wrangler.jsonc`, e.g.
   `{ "pattern": "joker-api.example.com", "custom_domain": true }` (the zone must be on Cloudflare).
4. `npm run deploy`. The first deploy creates the `Room` Durable Object class (SQLite-backed,
   works on the Workers Free plan).
5. Give the frontend the URL you get (`https://joker-backend.<account>.workers.dev` or your
   custom domain) as `VITE_API_URL`.

Alternatively, route the API under the same hostname as the site (for example
`joker.example.com/api/*`) and leave `VITE_API_URL` empty: the frontend then calls its own origin.
