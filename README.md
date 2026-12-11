## NOTE: this should be considered as an "experimental" or "unstable" build at this stage. Some features may not work at all, but over time I will patch whatever holes there are and improve the feature set. This fork is built on a much more solid foundation than the extension version due to a large refactor, which makes it feasible to expand on it unlike the extension. If you decide to use this and encounter an issue (as you almost certainly will!) pull requests are much appreciated as well as threads in the issues tracker. See the Discussions tab for development updates/blogs.

# Multihog D&D Framework

*A highly customizable and modular standalone RPG platform and simulation engine.*

Multihog is a standalone AI RPG engine built on a modified fork of [SillyTavern](https://github.com/SillyTavern/SillyTavern). It integrates the Multihog D&D Framework and uses SQLite for chats, lorebooks, and campaign state.

Started off as a humble "RPG State Tracker" but has since expanded into a more ambitious game engine, simulation system, and modular RPG platform where you can even make your own RPGs with their own systems and game logic — and all of this can be done through AI prompting via numerous integrated AI wizards/tools.

By default, ships with a plug-and-play "hardcore" setup that can best be described as simulation autism. Actions have consequences, and there is no scaling. The dragon will kick you to the curb even if you're level 2. The core aim and philosophy is to deliver an immersive experience through robust simulation logic, using realistic time passage as the backbone that ties into numerous other systems, and this aforementioned "player-agnosticism/neutrality." Fundamentally it acts as a cohesive RPG framework as well as an anti-sycophancy system.

I know it says "D&D Framework," but in addition to fantasy, the system works just as well for casual "slice of life" scenarios, modern settings, or anything else imaginable, so you're by no means limited to wizards and goblins. Everything is FULLY customizable and homebrew-friendly, complete with AI wizards, so next to no technical knowledge is required.

---

<p align="center">
  <img src="https://github.com/user-attachments/assets/878e437c-e7b4-4140-94b9-f9a14aab1002" width="60%" alt="A basic character sheet" />
  <br>
  <em>A basic character sheet</em>
</p>

---

### The Core Components:

1. 🖥️ **RPG State Tracker** -  Extracts and maintains HP, inventory, party, buffs, XP, spells, and more via a dedicated second-pass model. Injects a rolling State Memo back into each prompt to keep the AI (and you) on track.
2. 🎲 **Hybrid RNG System** - A dual-engine approach to tabletop physics.
   - RNG Queue: Pre-seeded deterministic dice injected into every turn. Cheaper than using tool calls and very smooth when a lot of rolls are used in sequence such as in combat.
   - Tool Call RNG: Enables a commitment logic where the AI must declare a DC before seeing the result, completely preventing sycophancy.
3. 🤖 **Lorebook Agent** - Automatically creates, activates/deactivates, updates, consolidates, etc, lorebook entries, ensuring long-term memory despite summarization.
4. 🌍 **World Progression** - A location-centric macro simulator that creates daily (or more frequent) prose reports from readable location lore and an optional world skeleton. Reports steer the narrator immediately and are realized lazily by Map Evolution; granular entities and hidden maps remain outside WP authority.
5. 🗺️ **Map Evolution** - Dungeons and settlements evolve autonomously. Enemies may repopulate or set up ambushes, third-party scavengers may enter, etc.

Together they solve the four core problems of LLM tabletop RP: the AI forgetting your inventory/spells, the AI forgetting long-term context, you always winning (aka. plot armor), and the world being static outside of the immediate player's bubble. I have high confidence in the system's reliability—you can just play and not worry about tinkering with much of anything.

---

<p align="center">
  <img src="https://github.com/user-attachments/assets/9d7303bf-1a1a-4309-b5f8-5a2d78e026e2" width="60%" alt="Combat in progress" />
  <br>
  <em>What is even Map Evolution? Well, this screenshot illustrates it quite well!</em>
</p>

---

## Highlights

- **Full Mobile support**: Continue on your phone where you left off on desktop.
- **AI-powered effortless creation**: generate entire game systems effortlessly from plain language prompts. AI handles it all.
- **Automatic spell slot tracking**: via 🔵 pips in the UI; never worry about remembering how many you have left.
- **Buff/debuff temporal decay**: via [TIME] delta tracking; statuses expire automatically over time based on time elapsed.
- **CYOA Mode**: Offers you clickable choices for frictionless gameplay. Completely optional, of course.
- **Auto model-switching**: The best models for the task.
- **Party-benching system**: Send your squad on quests; they will automatically eventually return, and their success/failure depends on their aptitude and RNG.
- **Custom fields, AI theme wizard, reorderable sections**; track whatever you want beyond the stock fields and customize the visuals to your liking.
- **Robust character creation options**: Specify detailed character information, a simple description, or just roll a completely random character.
- **Save your RPGs as Game Cartridges**: A complete snapshot of your RPG configuration. Importing and exporting is supported for easy backups or even sharing.
- **Homebrew-friendliness** and flexibility in general, supporting any genre.
- **Autonomous Lorebook Agent** handles your lorebooks completely hands-free, with no configuration necessary.
- **Talk to the models directly via (💬)**, making editing or adding things easy.
- **AI Portrait Generation and Real-Time Visualization Mode**: Portraits for everything, and a visualizer viewport.
- **Life/dating sim-style friendship/affection component**: Build friendships and romance.
- **d100 support** for percentage-based systems/calculations.
- **Adventure Companion**: Learn the framework with an optional Tutorial Mode, discuss your adventure, update campaign state or lore, and even ask it to take your next turn.
- **Efficient Dual-Engine RNG**: Deterministic queue for instant combat; tool calls for narrative skill checks.
- **Detailed Maps**: Granular asset-level maps that constantly evolve and develop their own micro-narratives even when you're not around.

---

<p align="center">
  <img src="[docs/screenshots/combat-in-progress.png](https://github.com/user-attachments/assets/12b5d6cb-c463-48a9-9ebd-33cdd2b60291)" width="100%" alt="Combat in progress" />
  <br>
  <em>Some combat in progress</em>
</p>

---

## Installation

Install Git and the Node.js version listed in [.node-version](.node-version). Clone the standalone repository with `git clone https://github.com/MultihogAurelius/MultihogDnDFramework-Standalone.git`. Run `Start.bat` on Windows or `bash start.sh` on macOS and Linux from the checkout.

### API support

Multihog supports only OpenAI-compatible endpoints. If you want support for a non-OpenAI-compatible endpoint, such as Anthropic's native API, please open a pull request with the necessary changes.

### Updates

Use the in-app update prompt, or stop Multihog and run `git pull --ff-only origin` before restarting. On Windows, `UpdateAndStart.bat` also pulls and starts the app.

Pushes to `main` get a `multihog-vYEAR.MONTH.COUNT` tag on GitHub by default. The year and month come from the push date in UTC, and the count is the workflow run number. Include `[skip version]` in the head commit message to skip tagging that push. The app displays the version tag for its running commit. Untagged checkouts and source archives display the package baseline, `2026.12.16`.

### Memo and map history storage

The extension stores memo and dungeon-map histories as compressed files in SillyTavern's `data/<user>/user/files/` directory. When older histories remain in `settings.json`, a startup popup offers to migrate them; you can defer and use **General & Visuals → Core & Branching → Check and migrate memo/map histories** later. The process keeps a small file reference and checksum in `settings.json`. It uses SillyTavern's built-in file API and needs no server plugin or download step. The internal files appear as disabled attachments and are managed by the extension.

## Usage Guide

1. **Initial Setup:** Use Character Creator to build a player character, use Instant Action to start quickly, or paste an existing sheet into Raw View. Choose or create a narrator in Narrator Configuration. For example, name it Game Master.
2. **Auto-Tracking:** As you roleplay, the extension intelligently parses assistant responses. It detects losses of HP, new loot, or combat triggers, stitching together multi-part tool-call responses and running background passes to update the state.
3. **Prompt Injection & Execution:** The State Memo and RNG Queue are injected seamlessly into your outgoing prompt to act as the "source of truth." For narrative actions, the framework dynamically catches and resolves the AI's `RollTheDice` tool calls.
4. **World Progression Skeleton & Settings:** Optionally create a macro-only world skeleton of locations, factions, and conflicts. Locations become simulation subjects while factions and conflicts provide wider context; named NPCs are established through play and ordinary lore instead.

### Initial Setup Video Guide

https://www.youtube.com/watch?v=82Lt9pRYFS0

---

<p align="center">
  <img src="https://github.com/user-attachments/assets/368d05be-009b-4f0d-b753-5c3cf8ae7dad" width="60%" alt="Combat in progress" />
  <br>
  <em>Area maps are detailed and dynamic</em>
</p>

---

## A Summarizer is Mandatory

- 🧠 **[Summaryception](https://github.com/Lodactio/Extension-Summaryception):** Bundled natively as a built-in extension under [`public/scripts/extensions/summaryception/`](public/scripts/extensions/summaryception/) to summarize and hide verbatim messages as intended by the framework.

---

<div align="center">
  <figure>
    <img width="1918" height="982" alt="Screenshot 2026-06-18 195917" src="https://github.com/user-attachments/assets/e7e9e81d-0cfd-44a1-9a94-61e72d046d5a" />
    <em>Some pre-dungeon recruitment in a World of Warcraft scenario</em>
  </figure>
</div>

<div align="center">
  <figure>
    <img width="1918" height="982" alt="Screenshot 2026-06-18 195917" src="https://github.com/user-attachments/assets/6ad4aaca-0d28-4948-a33e-682a02e86791" />
    <em>A rough-looking situation in the same run</em>
  </figure>
</div>

<div align="center">
  <figure>
    <img width="1918" height="982" alt="Screenshot 2026-06-18 195917" src="https://github.com/user-attachments/assets/e229e61c-c667-4471-ba44-02adc3836c3f" />
    <em>A pyrrhic victory — the novice mage saves the day</em>
  </figure>
</div>

---

## License

Copyright (c) 2026 MultihogAurelius for the Multihog contributions. SillyTavern and third-party components retain their existing copyright and license notices.

The combined application is distributed under the [GNU Affero General Public License v3.0](LICENSE). The incorporated [Multihog D&D Framework](https://github.com/MultihogAurelius/SillyTavern-MultihogDnDFramework) retains its [GNU GPL notice and license](public/scripts/extensions/multihog/README.md#license). Section 13 of the AGPL permits combining code under these licenses.

This repository also bundles **[Summaryception](https://github.com/Lodactio/Extension-Summaryception)** (`Lodactio/Extension-Summaryception`) under the [GNU Affero General Public License v3.0](public/scripts/extensions/summaryception/LICENSE); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attribution and modification details.

The app links to this repository from **Source code**. If you run a modified build for remote users, make the complete Corresponding Source for the version they use available to them at no charge and link to it from the app. The source includes the scripts needed to build, install, and run that version.
