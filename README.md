# Quiz Buzzer

An interactive multiplayer quiz and party game web app designed for game nights, watch parties, and live events.

## Website

Access the live app in any browser (desktop, tablet, or smartphone):

- **Live Website:** https://codeggerer.github.io/QuizBuzzer/

## Roles

- **Game Master:** The main display screen (TV, projector, or monitor) showing the stage, active game mode, reveals, and an animated live leaderboard.
- **Controller:** An optional remote control view (ideal for a tablet or phone) to switch modes, start timers, manage rounds, adjust scores, and toggle the Game PIN overlay on the Game Master screen.
- **Player:** The mobile or desktop participant view where players buzz in, type answers, draw, vote, and compete.

## Game Modes

1. **Buzzer Mode**
   Fastest-finger buzzer with optional answer countdowns, wrong-answer lockouts, and automatic or manual point awards.
2. **Text Mode**
   Players submit written answers before the timer expires, followed by a synchronized reveal for evaluation.
3. **Quiz (Kahoot) Mode**
   Four-color choice rounds (Red, Blue, Yellow, Green) with speed-based scoring for the fastest correct answers.
4. **Survival Mode**
   Players compete with a set number of lives (hearts) and lose lives either through timed group voting or manual Controller deductions until the last player standing wins.
5. **Drawing Mode**
   Players draw a prompt on an interactive canvas (brush sizes, color palette, fill bucket, eraser, undo) and vote anonymously on the gallery submissions.
6. **Lying Mode**
   Bluffing game where players write convincing fake answers to a prompt and earn points by spotting the truth or fooling other players.

## Features & Settings

- **Flexible Scoring:** Choose between **Standard** (automatic points, configurable win/minus points, optional negative scores) and **Manual** scoring.
- **Per-Mode Timers:** Customize round durations, voting ranks, starting lives, and speed-bonus values directly in the settings menu.
- **Live Scoreboard:** Real-time rank updates with animated point popups and overtake transitions on the Game Master display.

## Running Locally

```bash
npm install
npm start
```

Then open `http://localhost:3000` in your browser.
