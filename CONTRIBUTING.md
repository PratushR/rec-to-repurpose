# Contributing

Thank you for wanting to help. Two things are different here from most projects.

## 1. This repository is a copy

The app is developed in a private repository, and this one gets a copy of each release.

- **Issues** are welcome: bugs, ideas, questions about running your own copy.
- **Pull requests** are welcome too, but they are not merged with the button. I carry an accepted change over by hand. It
  arrives here with the next release, with you named as its author, and then the pull request is closed.
- Small ones are much easier to carry over. For anything big, open an issue first.

## 2. The contributor agreement

Before a change of yours goes in, you agree to the [contributor agreement](CLA.md) by ticking the box in your pull
request. In short: you keep the copyright in your work, and you let me use it under any licence. That is what lets the
app stay AGPL here while I also sell it ready to use.

## Setting up

Follow "Run it from the source" in the [README](README.md), then, in `desktop/`:

```
npm test                                          the tests. They need ffmpeg, but no keys and no internet
node test/ui-demo.js                              every screen in your browser, with made-up calls
node test/staged-call.js --mic 1-45 --cam 3-30    a pretend call in a throwaway Chrome window, for a running app
npx electron . --data <folder>                    the app with settings and calls of its own, in that folder
npx electron . --selftest --data <folder>         records you for 10 seconds and says in the log whether all is well
```

The server's tests need a Supabase, and make and delete accounts in it. Use a local one (`supabase start`, needs Docker);
the exact steps are the `server` job in [ci.yml](.github/workflows/ci.yml).

## House rules

- A recording must never be lost: what is on the disk stays until it has arrived somewhere else.
- The app must never disturb the call: it reads the camera beside the call app, never instead of it.
- No new packages when a few lines do. The installed app has none besides Electron and ffmpeg.
- No key goes into the app. What is in it, anyone can take out.
- No real people in tests: made-up names, and addresses at `example.com`.
