# Rec to Repurpose

**Your calls record themselves, as separate files you can cut clips from.** Open source, for Windows and Mac.

**[Download the app](https://contentforcoach.com/download)** · [Run it yourself](#run-it-from-the-source) · [Where your calls go](#where-your-calls-go)

https://github.com/user-attachments/assets/8b14f94d-fd4e-448e-9220-effbc27535d5

It sits in the system tray (on a Mac, the menu bar) and waits. When a call starts in Zoom, Google Meet or another call in
your browser, it starts recording. You press nothing, and no bot joins. After you hang up, you get one folder for the
call, in your Google Drive or in a folder you choose:

| File | What is in it |
|---|---|
| `camera.mp4` | You, full frame, with only your own voice |
| `screen.mp4` | The screen, with three sound tracks: both voices, yours, theirs |
| `mic.m4a` | Your voice alone |
| `others.m4a` | Everyone else |
| `transcript.md` · `transcript.json` | Who said what, and when. The JSON has a time for every word |

All files start at the same moment, so they line up in a video editor.

**Why not Zoom's recording, or OBS?** Zoom's covers Zoom calls, and is usually one video with everyone in it. OBS can do
most of this if you set it up and remember to start it. This one starts by itself, in any of these apps, and you get the
same files every time.

**Please tell people that you record them.** The app doesn't announce itself to the others on the call, and in many
places the law asks for it.

## Where your calls go

- Videos go from your computer to your own Drive or folder. They never pass through my server.
- For the transcript, the sound goes to Google's Gemini API: with your own key directly, in the paid app through
  `website/api/transcribe.mjs`, which neither stores nor logs it.
- The copy on your computer is deleted 7 days after it arrived in Drive or your folder.

## Use it, or run it yourself

![The app while it records a Zoom call](docs/app.png)

| | [The app](https://contentforcoach.com/download) | Your own copy |
|---|---|---|
| Setup | Install it, sign in with Google | About 15 minutes, with a terminal |
| Cost | Free for 7 days, then $21 a month or $180 a year | Only what Google charges you for transcripts: about 1 cent for 5 minutes of call in my test |
| Transcripts | Included, 30 hours of calls a month | With your own Gemini key |
| Google Drive | Sign in and done | With a Google Cloud client you make, or save to a folder instead |
| Account | Yes | None |

## Run it from the source

You need [Node](https://nodejs.org) 24 or newer, [ffmpeg](https://ffmpeg.org/download.html) that runs when you type
`ffmpeg`, and a [Gemini API key](https://aistudio.google.com/apikey). Windows 11, or macOS 14.2 or newer with Xcode's
command line tools.

1. Get the code and its packages:
   ```
   git clone https://github.com/PratushR/rec-to-repurpose.git
   cd rec-to-repurpose/desktop
   npm install
   ```
2. Build the small programs that notice a call: `npm run helpers` on Windows, `bash mac/build.sh` on a Mac.
3. Copy `.env.example` in the project's main folder to `.env`, and put your key after `GEMINI_API_KEY=`.
4. `npm start`

With a key of your own, the app needs no account and never talks to my server. On the Google step choose **Later**, then
pick a folder in Settings under **Save to a folder**.

**For Google Drive** make a client in your own [Google Cloud project](https://console.cloud.google.com/auth/clients) (type:
Desktop app), switch on the Drive API there, and put the two values into `.env`. The app asks only for `drive.file`: it
sees the files it made itself, nothing else in your Drive.

**For an installer** run `npm run dist:win` or `npm run dist:mac`. It isn't signed, so Windows or your Mac will warn about
it. Your Gemini key is never packed into it: put a `.env` beside the installed app's settings
(`%APPDATA%\Rec to Repurpose` or `~/Library/Application Support/Rec to Repurpose`).

## What it can't do yet

- **Mac:** it is built and tried on GitHub's Macs, and little on people's own. Wear headphones: on speakers, both voices
  end up in one file. It also can't tell that you turned your camera off, so it films to the end of the call.
- **Other call apps:** tried with Zoom, and with Google Meet in Chrome. Teams, Webex, Slack, WhatsApp and Discord are
  recognised, but I haven't tried them. Tell me how it went.
- **Two screens:** it records the one your mouse is on when the call starts.
- **Clips:** it doesn't cut them. You get the files to cut from.

## How it is built

```
desktop/            the app (Electron)
  main.js           ties it together: window, REC pill, tray, settings
  lib/rules.js      when to start, stop, film and cut
  recorder.js       records screen, camera, microphone and the computer's sound
  lib/finish.js     lines the raw files up and makes the ones you open
  lib/transcribe.js the transcript, in pieces, with your voice kept apart from the others
  lib/drive.js      Google sign-in and uploads that go on after a restart
  win/ · mac/       small native helpers: who holds the microphone, who uses the camera
website/api/        the paid app's server: accounts, plans, passing sound on to Gemini
supabase/           its database: an email, a plan, minutes used. Nothing of a call
```

You don't need `website/api` and `supabase` for your own copy. They are here so that anyone can read what happens to
their calls.

## Helping

Bugs, ideas and questions: open an issue. For changes to the code read [CONTRIBUTING.md](CONTRIBUTING.md) first: this
repository is a copy of each release, so pull requests are carried over by hand. Security problems go
[here](SECURITY.md), privately.

## Licence

Copyright © 2026 Pratush Rajpurohit. [AGPL-3.0](LICENSE) or any later version: you can use, change and share it. If you
give a changed copy to other people, or run one as a service for them, they must get your changes under the same licence.

**The name and the logo** "Rec to Repurpose" are not part of that. Run your own copy under its name, write about it, say
that your project is based on it. But a copy that you offer to other people needs a name and a logo of its own. Please
take the links to contentforcoach.com out of it too.

It uses [Electron](https://www.electronjs.org) (MIT), [ffmpeg](https://ffmpeg.org) as packaged by
[ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) (GPL-3.0) and icons from [Lucide](https://lucide.dev)
([ISC and MIT](desktop/ui/icons-LICENSE.txt)).
