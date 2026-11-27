# Usage backdrop

A Claude Code mod that draws your Claude plan usage behind the conversation in the Claude desktop app.

- A blue tide down the right edge shows the weekly rate-limit window as a water level, with its percentage and reset day at the foot.
- A ring near the top right shows the 5-hour window, with the percentage as the single amber figure and the reset time beneath it.
- A strip of thin bars under the ring shows tokens per day for the last 30 days, read from the Claude Code transcripts under `~/.claude/projects`. Today's bar is blue, and a "refreshed" line shows when the figures were last read.

The 5-hour and weekly figures come from the engine and update after each reply. The transcript scan runs once a minute and reads only bytes added since the last scan. Both gauges turn amber from 60 percent and pulse slowly above 85 percent. No red is used.

`/usage-backdrop` prints the figures behind the scene and forces a rescan.

Colours follow John Wroath's personal palette: graphite and slate surfaces, electric blue on dark and deep blue on light, amber as the one highlight, IBM Plex type where it is installed. The scene follows the app's light or dark mode.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install usage-backdrop --marketplace AnimalMother77/Claude-usage-backdrop
```

Answer `y` to add the marketplace, then choose a scope (user scope loads it in every session).

From a shell:

```
claude plugin install usage-backdrop --marketplace AnimalMother77/Claude-usage-backdrop
```

In the Claude desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `AnimalMother77/Claude-usage-backdrop`, then Add plugin.

A mod installed at the user scope from a terminal also loads in the desktop app's local sessions, and the backdrop draws there.

## Requirements

- A Claude subscription plan (Pro or Max). On an API key, Bedrock or Vertex there are no rate-limit windows, so the two gauges show "no data" and only the 30-day skyline draws.
- The desktop app or mobile app. The terminal and editors draw no backdrop, and the mod does nothing visible there.
- Claude Code 2.1.331 or later.

## What it reads

The mod reads your own transcript files under `~/.claude/projects` to count tokens by day. It writes nothing outside Claude Code's own plugin state and store, and it makes no network requests.
